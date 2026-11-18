import { raceSentinel } from '../../internal/race-sentinel-test-utils';
import { hostileRejections } from '../../internal/hostile-promise-test-utils';
import {
  describe,
  expect,
  test,
  beforeAll,
  afterAll,
  spyOn,
  jest,
} from 'bun:test';
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';
import * as net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as zlib from 'node:zlib';
import * as responseDecoding from '../internal/response-decoding';
import { NodeAdapter } from './node-adapter';
import { FetchAdapter } from './fetch-adapter';
import { BodyBytes } from '../internal/body-bytes';
import { listenForStreamFailureSettled } from '../internal/stream-failure-settled';
import { listenForSendDispatch } from '../internal/send-dispatch';
import { listenForUploadSourceWait } from '../internal/upload-source-wait';
import {
  arrayBufferKindOf,
  readTypedArrayByteOffset,
} from '../../internal/binary-view';
import { MAX_COPIED_ARRAY_LENGTH } from '../../internal/array-copy';
import { isBuiltInNetworkSend } from '../internal/built-in-adapter';
import type { NodeAdapterConfig } from './node-adapter';
import { HTTPClient } from '../http-client';
import { CookieJar } from '../cookie-jar';
import {
  NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG,
  NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG,
  REQUEST_BODY_SETTLED_KEY,
  RESPONSE_STREAM_ABORT_FLAG,
  STREAM_FACTORY_CANCEL_KEY,
  STREAM_FACTORY_ERROR_FLAG,
  EFFECTIVE_REQUEST_HEADERS_KEY,
  STREAM_ABORT_HEADERS_KEY,
  STREAM_ABORT_STATUS_KEY,
  UPLOAD_SOURCE_STALL_GRACE_MS,
  UPLOAD_STALL_GRACE_MS,
} from '../consts';
import type {
  AdapterRequest,
  AdapterResponse,
  HTTPAdapter,
  StreamResponseInfo,
  WritableLike,
} from '../types';
import { startTestServer } from '../test-helpers/test-server';
import {
  scriptFormEntries,
  useScriptedFormEntries,
} from '../test-helpers/scripted-form-entries';
import { errorText } from '../test-helpers/error-text';
import type { TestServer } from '../test-helpers/test-server';
import {
  startTlsTestServer,
  startTlsTestServerDnsOnly,
  startTlsTestServerWith,
  getRevocationFixtures,
  detectCRLEnforcement,
  getTestCACert,
} from '../test-helpers/https-test-server';
import type { TlsTestServer } from '../test-helpers/https-test-server';

useScriptedFormEntries();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClient(
  config: NodeAdapterConfig = {},
  baseURL?: string,
  extra: Record<string, unknown> = {},
) {
  return new HTTPClient({
    adapter: new NodeAdapter(config),
    baseURL: baseURL ?? '',
    ...extra,
  });
}

// Minimal AdapterRequest for low-level adapter.send() tests. Unlike the mock
// adapter, NodeAdapter requires a full URL (it calls new URL(requestURL)) so
// these tests pass the server URL at construction time and splice it in here.
function makeAdapterRequest(
  url: string,
  overrides: Partial<AdapterRequest> = {},
): AdapterRequest {
  return {
    requestURL: url,
    method: 'GET',
    headers: {},
    body: null,
    ...overrides,
  };
}

// In-memory Writable that satisfies WritableLike. Used to capture streamed
// bytes without touching the filesystem. Node's Writable satisfies the
// structural WritableLike interface (write/end/once/on) so it can be returned
// directly from a streamResponse factory. Arrow functions prevent
// `unbound-method` lint errors when members are destructured.
function makeMemoryWritable() {
  const chunks: Buffer[] = [];

  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });

  return {
    stream,
    getBytes: () => Buffer.concat(chunks),
  };
}

// Writable that errors after receiving the specified number of bytes. Used to
// test the isStreamError path (disk full, stream destroyed mid-download, etc.)
function makeErrorWritable(errorAfterBytes: number) {
  let received = 0;

  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received >= errorAfterBytes) {
        callback(new Error('Simulated write failure (disk full)'));
      } else {
        callback();
      }
    },
  });
}

test('a Location is followed whole: one field by both adapters, separate fields by NodeAdapter as the first that is not empty', async () => {
  // Raw, so a `Location` can be sent as separate fields.
  const locations: Record<string, string[]> = {
    '/one-comma': ['/files/Project, /summary.pdf'],
    '/one-repeat': ['/a, /a'],
    '/one-empty-first': [', /b'],
    '/fields-empty-first': ['', '/b'],
    '/fields-two': ['/a', '/b'],
  };
  const targets: string[] = [];
  const server = net.createServer((socket) => {
    socket.once('data', (data) => {
      const target = data.toString('latin1').split(' ')[1] ?? '';
      const fields = locations[target];
      targets.push(target);
      socket.end(
        `${fields === undefined ? 'HTTP/1.1 200 OK' : 'HTTP/1.1 302 Found'}\r\n${(fields ?? []).map((field) => `Location: ${field}\r\n`).join('')}Content-Length: 0\r\nConnection: close\r\n\r\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const followed = async (
    adapter: NodeAdapter | FetchAdapter,
    start: string,
  ): Promise<string | undefined> => {
    targets.length = 0;
    const client = new HTTPClient({
      adapter,
      baseURL: `http://127.0.0.1:${String(port)}`,
      followRedirects: true,
    });
    await client.get(start).send();
    return targets[1];
  };

  try {
    for (const adapter of [new NodeAdapter(), new FetchAdapter()]) {
      expect(await followed(adapter, '/one-comma')).toBe(
        '/files/Project,%20/summary.pdf',
      );
      expect(await followed(adapter, '/one-repeat')).toBe('/a,%20/a');
      expect(await followed(adapter, '/one-empty-first')).toBe('/,%20/b');
    }

    // Separate fields NodeAdapter reads as such: the first that is not empty, whole.
    // `fetch` joins them (`, /b`, `/a, /b`), which FetchAdapter follows as one.
    expect(await followed(new NodeAdapter(), '/fields-empty-first')).toBe('/b');
    expect(await followed(new NodeAdapter(), '/fields-two')).toBe('/a');
    expect(await followed(new FetchAdapter(), '/fields-two')).toBe('/a,%20/b');
  } finally {
    server.close();
  }
});

test('through HTTPClient, a socket request follows a same-origin redirect on the socket and refuses one to another origin, its target reported', async () => {
  const socketPath = path.join(
    os.tmpdir(),
    `lifecycleion-redirect-${String(process.pid)}-${String(Date.now())}.sock`,
  );
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method ?? ''} ${req.headers.host ?? ''}${req.url ?? ''}`);
    req.resume();
    const location =
      req.url === '/same'
        ? '/landed'
        : req.url === '/away'
          ? 'http://other.test/next'
          : undefined;
    if (location === undefined) {
      res.end('ok');
    } else {
      res.writeHead(307, { location });
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  try {
    const client = new HTTPClient({
      adapter: new NodeAdapter({ socketPath }),
      baseURL: 'http://localhost',
      followRedirects: true,
    });

    const same = await client.post('/same').text('body').send();
    expect(same.status).toBe(200);
    expect(same.requestURL).toBe('http://localhost/landed');

    seen.length = 0;
    const builder = client.post('/away').text('secret');
    const away = await builder.send();
    expect(builder.error?.code).toBe('adapter_error');
    // The hop the adapter refused, as any refusal of a hop before it is sent reports it.
    expect(away.requestURL).toBe('http://other.test/next');
    expect(String(builder.error?.cause)).toContain(
      'does not follow a redirect to another origin from a socketPath request',
    );
    // Nothing went anywhere after the redirect: not over the socket, nor over TCP.
    expect(seen).toEqual(['POST localhost/away']);
  } finally {
    server.close();
    fs.rmSync(socketPath, { force: true });
  }
});

test("a form is sent as NodeAdapter's 0% callback leaves it, and an aborted one is never read", async () => {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('latin1'));
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const form = new FormData();
    form.append('removed', 'gone');
    const answer = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${port}/upload`,
      method: 'POST',
      headers: {},
      body: form,
      onUploadProgress: (event) => {
        if (event.progress === 0) {
          form.delete('removed');
          form.append('late', new File(['csv'], 'reports/late.csv'));
        }
      },
    });

    expect(answer.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('name="late"; filename="late.csv"');
    expect(bodies[0]).not.toContain('removed');

    // Already aborted: refused before the form's entries are read.
    let reads = 0;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- restored below
    const entries = FormData.prototype.entries;
    FormData.prototype.entries = function (this: FormData) {
      reads++;
      return entries.call(this);
    } as typeof entries;
    const controller = new AbortController();
    controller.abort();
    let rejection: unknown;
    try {
      await new NodeAdapter()
        .send({
          requestURL: `http://127.0.0.1:${port}/upload`,
          method: 'POST',
          headers: {},
          body: form,
          signal: controller.signal,
        })
        .catch((error: unknown) => {
          rejection = error;
        });
    } finally {
      FormData.prototype.entries = entries;
    }

    expect((rejection as Error | undefined)?.name).toBe('AbortError');
    expect(reads).toBe(0);
    expect(bodies).toHaveLength(1);
  } finally {
    server.close();
  }
});

test('the request target keeps an empty query, as fetch sends it', async () => {
  const targets: string[] = [];
  const server = http.createServer((req, res) => {
    targets.push(req.url ?? '');
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const paths = [
    '/search?',
    '/search?#frag',
    '/search',
    '/search?a=1',
    '/a%3F?',
  ];

  try {
    for (const adapter of [new NodeAdapter(), new FetchAdapter()]) {
      targets.length = 0;
      for (const urlPath of paths) {
        await adapter.send({
          requestURL: `http://127.0.0.1:${String(port)}${urlPath}`,
          method: 'GET',
          headers: {},
        });
      }

      expect(targets).toEqual([
        '/search?',
        '/search?',
        '/search',
        '/search?a=1',
        '/a%3F?',
      ]);
    }
  } finally {
    server.close();
  }
});

test('an async sink write holds the response until it fulfils: writes run one at a time, in order, and end comes after the last', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    let index = 0;
    const timer = setInterval(() => {
      res.write(`chunk-${String(index)};`);
      index++;
      if (index === 5) {
        clearInterval(timer);
        res.end();
      }
    }, 15);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const written: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let pendingAtEnd = -1;
  // The first write is the slowest, so a write that overtook it would land first.
  let delay = 80;
  const sink = Object.assign(new EventEmitter(), {
    async write(chunk: Uint8Array) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const wait = delay;
      delay = 5;
      await new Promise((resolve) => setTimeout(resolve, wait));
      written.push(Buffer.from(chunk).toString());
      inFlight--;
      return true;
    },
    end(cb?: (err?: Error | null) => void) {
      pendingAtEnd = inFlight;
      cb?.();
    },
    destroy() {},
  });

  try {
    const result = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${String(port)}/`,
      method: 'GET',
      headers: {},
      streamResponse: () => sink,
    });

    expect(result.status).toBe(200);
    expect(result.isStreamError).toBeUndefined();
    expect(written.join('')).toBe('chunk-0;chunk-1;chunk-2;chunk-3;chunk-4;');
    expect(maxInFlight).toBe(1);
    expect(pendingAtEnd).toBe(0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a sink that closes while end waits on an async write fails the download rather than hanging', async () => {
  const server = http.createServer((_req, res) => {
    res.end('hello');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  let isClosed = false;
  const sink = Object.assign(new EventEmitter(), {
    async write() {
      // Its owner destroys it while the write is still running.
      setTimeout(() => sink.destroy(), 10);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return true;
    },
    end(cb?: (err?: Error | null) => void) {
      if (!isClosed) {
        cb?.();
      }
    },
    destroy() {
      if (!isClosed) {
        isClosed = true;
        sink.emit('close');
      }
    },
  });

  try {
    const result = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${String(port)}/`,
      method: 'GET',
      headers: {},
      signal: AbortSignal.timeout(2000),
      streamResponse: () => sink,
    });

    expect(result.isStreamError).toBe(true);
    expect(result.streamErrorCode).toBe('stream_write_error');
    expect((result.errorCause as Error).message).toBe(
      'Writable closed before the response body was fully written',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.each(['abort', 'close'] as const)(
  'cleans up a pending streamResponse factory after %s',
  async (mode) => {
    let response: http.ServerResponse | undefined;
    const server = http.createServer((_req, res) => {
      response = res;
      res.writeHead(200, { 'Content-Length': '100' });
      res.flushHeaders();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No test address');
    }
    const controller = new AbortController();
    const entered = Promise.withResolvers<AbortSignal>();
    const factory = Promise.withResolvers<Writable>();
    const { stream } = makeMemoryWritable();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const pending = new NodeAdapter()
      .send(
        makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
          signal: controller.signal,
          streamResponse: (_info, context) => {
            entered.resolve(context.signal);
            return factory.promise;
          },
        }),
      )
      .then(
        (result) => result,
        (error: unknown) => error,
      );
    try {
      const signal = await entered.promise;
      if (mode === 'abort') {
        controller.abort();
      } else {
        response?.socket?.end();
      }
      const result = await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(
            () => reject(new Error('Adapter did not settle')),
            1000,
          );
        }),
      ]);
      expect(signal.aborted).toBe(true);
      if (mode === 'abort') {
        expect(result).toBeInstanceOf(Error);
      } else {
        expect((result as AdapterResponse).isStreamError).toBe(true);
      }
      factory.resolve(stream);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(stream.destroyed).toBe(true);
    } finally {
      clearTimeout(deadline);
      factory.resolve(stream);
      controller.abort();
      stream.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pending;
    }
  },
);

test('a buffered body that cannot be joined settles as a stream error, not an uncaught exception', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '4' });
    res.end('body');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  // As one array too large to allocate fails, under a `maxResponseBytes` of `Infinity`.
  const tooLarge = new RangeError('Array buffer allocation failed');
  const concatSpy = spyOn(BodyBytes.prototype, 'bytes').mockImplementation(
    () => {
      throw tooLarge;
    },
  );
  try {
    const response = await new NodeAdapter().send(
      makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`),
    );

    expect(response.status).toBe(200);
    expect(response.isStreamError).toBe(true);
    // Terminal, as a stream error is: a retryable status would fetch the same body again.
    expect(response.streamErrorCode).toBe('stream_response_error');
    expect((response.errorCause as Error).message).toContain(
      'Response body is too large to hold in one array; use streamResponse',
    );
    expect((response.errorCause as Error).cause).toBe(tooLarge);
  } finally {
    concatSpy.mockRestore();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a buffered body whose chunk cannot be kept settles as a stream error, not an uncaught exception', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '4' });
    res.end('body');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  // As a block that cannot be allocated fails.
  const failure = new RangeError('Array buffer allocation failed');
  const appendSpy = spyOn(BodyBytes.prototype, 'append').mockImplementation(
    () => {
      throw failure;
    },
  );
  try {
    const response = await new NodeAdapter().send(
      makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`),
    );

    expect(response.status).toBe(200);
    expect(response.isStreamError).toBe(true);
    expect(response.streamErrorCode).toBe('stream_response_error');
    expect((response.errorCause as Error).message).toContain(
      'Response body could not be kept',
    );
    expect((response.errorCause as Error).cause).toBe(failure);
  } finally {
    appendSpy.mockRestore();
    await new Promise((resolve) => server.close(resolve));
  }
});

test.each([
  ['a buffered body past maxResponseBytes', 200, 'response_too_large'],
  ['a buffered body whose chunk cannot be kept', 200, 'stream_response_error'],
  ['a 205 whose bytes are declared past maxResponseBytes', 205, undefined],
] as const)(
  '%s settles when its teardown throws, the throw reported',
  async (label, status, code) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(status, { 'Content-Length': '4' });
      res.end('body');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address() as AddressInfo;
    const teardownFailure = new Error('teardown');
    const { createResponseBodySource } = responseDecoding;
    const sourceSpy = spyOn(
      responseDecoding,
      'createResponseBodySource',
    ).mockImplementation((...args) => ({
      ...createResponseBodySource(...args),
      release: () => {
        throw teardownFailure;
      },
    }));
    const appendSpy =
      label === 'a buffered body whose chunk cannot be kept'
        ? spyOn(BodyBytes.prototype, 'append').mockImplementation(() => {
            throw new RangeError('Array buffer allocation failed');
          })
        : undefined;
    const reports: unknown[] = [];
    const onError = (event: Event): void => {
      reports.push((event as ErrorEvent).error);
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);

    try {
      const response = await new NodeAdapter().send(
        makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
          maxResponseBytes:
            label === 'a buffered body whose chunk cannot be kept' ? 1000 : 2,
        }),
      );

      expect(response.status).toBe(status);
      expect(response.streamErrorCode).toBe(code);
      expect(reports.map((report) => (report as Error).cause)).toEqual([
        teardownFailure,
      ]);
    } finally {
      globalThis.removeEventListener('error', onError);
      appendSpy?.mockRestore();
      sourceSpy.mockRestore();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);

test('a buffered body cancelled from its final progress event is not joined', async () => {
  const server = http.createServer((_req, res) => {
    // No Content-Length, so the 100% event comes from the end of the body.
    res.writeHead(200);
    res.end('body');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  const controller = new AbortController();
  const joinSpy = spyOn(BodyBytes.prototype, 'bytes');
  try {
    let caught: unknown;
    try {
      await new NodeAdapter().send(
        makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
          signal: controller.signal,
          onDownloadProgress: (event) => {
            if (event.progress === 1) {
              controller.abort();
            }
          },
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).name).toBe('AbortError');
    expect(joinSpy).not.toHaveBeenCalled();
  } finally {
    joinSpy.mockRestore();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an abort the moment a streamed body finishes leaves it delivered, its factory cleanup unrun', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '5' });
    res.end('hello');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  const controller = new AbortController();
  let didRunCleanup = false;
  let written = 0;
  try {
    const response = await new NodeAdapter().send(
      makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
        signal: controller.signal,
        streamResponse: (_info, context) => {
          context.signal.addEventListener('abort', () => {
            didRunCleanup = true;
          });
          const sink = new Writable({
            write(chunk: Buffer, _encoding, callback) {
              written += chunk.length;
              callback();
            },
          });
          // A caller that tears its batch down once the file is complete.
          sink.on('finish', () => {
            controller.abort();
          });
          return sink;
        },
      }),
    );

    expect(response.isStreamed).toBe(true);
    expect(written).toBe(5);
    expect(didRunCleanup).toBe(false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an abort mid-stream destroys the sink once', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.write(Buffer.alloc(1024));
    // Never ended: the abort is what stops it.
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  const controller = new AbortController();
  let destroyCalls = 0;
  let cleanups = 0;
  const sink: WritableLike = {
    write: (_chunk, callback) => {
      setImmediate(() => {
        callback?.(null);
        controller.abort();
      });
      return true;
    },
    end: (callback) => {
      callback?.();
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    destroy: () => {
      destroyCalls++;
    },
  };
  try {
    let caught: unknown;
    try {
      await new NodeAdapter().send(
        makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
          signal: controller.signal,
          streamResponse: (_info, context) => {
            context.signal.addEventListener('abort', () => {
              cleanups++;
            });
            return sink;
          },
        }),
      );
    } catch (error) {
      caught = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect((caught as Error).name).toBe('AbortError');
    expect(destroyCalls).toBe(1);
    expect(cleanups).toBe(1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an abort mid-stream is the answer before the factory's signal fires", async () => {
  // A cleanup listener on the factory's signal runs once the abort has answered, so a
  // request failure it provokes - here a request error emitted from it - does not stand
  // in for the abort, which carries the answer's status.
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.write(Buffer.alloc(1024));
    // Never ended: the abort is what stops it.
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  const realRequest = http.request;
  let sent: http.ClientRequest | undefined;
  const requestSpy = spyOn(http, 'request').mockImplementation(((
    ...args: Parameters<typeof http.request>
  ) => {
    sent = realRequest(...args);
    return sent;
  }) as typeof http.request);
  const controller = new AbortController();
  const sink: WritableLike = {
    write: (_chunk, callback) => {
      setImmediate(() => {
        callback?.(null);
        controller.abort();
      });
      return true;
    },
    end: (callback) => {
      callback?.();
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    destroy: () => {},
  };
  try {
    let caught: unknown;
    try {
      await new NodeAdapter().send(
        makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
          signal: controller.signal,
          streamResponse: (_info, context) => {
            context.signal.addEventListener('abort', () => {
              sent?.emit('error', new Error('cleanup tore the socket down'));
            });
            return sink;
          },
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).name).toBe('AbortError');
    const tags = caught as Record<PropertyKey, unknown>;
    expect(tags[RESPONSE_STREAM_ABORT_FLAG]).toBe(true);
    expect(tags[STREAM_ABORT_STATUS_KEY]).toBe(200);
  } finally {
    requestSpy.mockRestore();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an abort while a factory sets up is the answer before the factory's signal fires", async () => {
  // As mid-stream: a request error the factory's cleanup listener emits once the abort
  // has answered does not stand in for it, so the answer's status is kept.
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.write(Buffer.alloc(16));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  const realRequest = http.request;
  let sent: http.ClientRequest | undefined;
  const requestSpy = spyOn(http, 'request').mockImplementation(((
    ...args: Parameters<typeof http.request>
  ) => {
    sent = realRequest(...args);
    return sent;
  }) as typeof http.request);
  const controller = new AbortController();
  try {
    let caught: unknown;
    try {
      await new NodeAdapter().send(
        makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
          signal: controller.signal,
          streamResponse: async (_info, context) => {
            context.signal.addEventListener('abort', () => {
              sent?.emit('error', new Error('cleanup tore the socket down'));
            });
            queueMicrotask(() => controller.abort());
            await new Promise(() => {});
            return null;
          },
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).name).toBe('AbortError');
    expect((caught as Error).message).toBe(
      'Request aborted during streamResponse setup',
    );
    const tags = caught as Record<PropertyKey, unknown>;
    expect(tags[STREAM_FACTORY_ERROR_FLAG]).toBe(true);
    expect(tags[STREAM_ABORT_STATUS_KEY]).toBe(200);
  } finally {
    requestSpy.mockRestore();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a cancel a factory's cleanup listener makes after a stream failure leaves the failure the outcome", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    if (req.url === '/cut') {
      // Cut mid-body: the response fails, not the sink.
      res.write('part');
      setTimeout(() => res.socket?.destroy(), 20);
      return;
    }
    res.end('body-bytes');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  const client = new HTTPClient({
    adapter: new NodeAdapter(),
    baseURL: `http://127.0.0.1:${String(address.port)}`,
  });
  try {
    for (const [kind, code, cause] of [
      ['write fails', 'stream_write_error', 'disk full'],
      ['factory throws', 'stream_setup_error', 'cannot open sink'],
      ['response fails', 'stream_response_error', undefined],
    ] as const) {
      const controller = new AbortController();
      const builder = client
        .get(kind === 'response fails' ? '/cut' : '/file')
        .label('batch')
        .signal(controller.signal)
        .streamResponse((_info, context) => {
          // The rest of a batch, torn down when one of its downloads fails - in a
          // capture listener, which Bun runs ahead of every other.
          context.signal.addEventListener(
            'abort',
            () => {
              // By the label for the response failure, by the controller otherwise.
              if (kind === 'response fails') {
                client.cancelAllWithLabel('batch');
              } else {
                controller.abort('cleanup');
              }
            },
            true,
          );
          if (kind === 'factory throws') {
            throw new Error('cannot open sink');
          }
          return new Writable({
            write(_chunk, _encoding, callback) {
              callback(
                kind === 'response fails' ? null : new Error('disk full'),
              );
            },
          });
        });
      const response = await builder.send();

      expect(response.isCancelled).toBe(false);
      expect(builder.error?.code).toBe(code);
      if (cause !== undefined) {
        expect(builder.error?.cause?.message).toBe(cause);
      }
    }

    // The response failing while an async factory still opens its sink.
    {
      const controller = new AbortController();
      const builder = client
        .get('/cut')
        .signal(controller.signal)
        .streamResponse(async (_info, context) => {
          context.signal.addEventListener('abort', () => {
            controller.abort('cleanup');
          });
          await new Promise((resolve) => setTimeout(resolve, 100));
          return new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          });
        });
      const response = await builder.send();

      expect(response.isCancelled).toBe(false);
      expect(builder.error?.code).toBe('stream_response_error');
    }

    // A factory's own decline is no failure: a cancel its cleanup makes still cancels.
    let cancelAnswer: unknown;
    const declined = client.get('/file').streamResponse((_info, context) => {
      context.signal.addEventListener('abort', () => {
        cancelAnswer = declined.cancel('late');
      });
      return { cancel: true, reason: 'declined' };
    });
    const declinedResponse = await declined.send();

    expect(declinedResponse.isCancelled).toBe(true);
    expect(cancelAnswer).toBe('cancelled');
    // The decline came first, so its reason is the one kept.
    expect(declined.error?.cancelReason).toBe('declined');

    // One with no reason of its own takes that of the cancel its cleanup made.
    const reasonless = client.get('/file').streamResponse((_info, context) => {
      context.signal.addEventListener('abort', () => {
        reasonless.cancel('shutdown');
      });
      return null;
    });
    await reasonless.send();

    expect(reasonless.error?.cancelReason).toBe('shutdown');

    // A cancel of the caller's own is still a cancel.
    const controller = new AbortController();
    const builder = client
      .get('/file')
      .signal(controller.signal)
      .streamResponse(() => {
        controller.abort('caller');
        return new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        });
      });
    const response = await builder.send();

    expect(response.isCancelled).toBe(true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a factory that fails after a cancel answered the request is not told to the client as the stream failure that settled it', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('body');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  const controller = new AbortController();
  let settledCalls = 0;
  const request = makeAdapterRequest(
    `http://127.0.0.1:${String(address.port)}/`,
    {
      signal: controller.signal,
      streamResponse: async () => {
        // Cancelled while the sink is opening, and the factory then fails.
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error('cannot open sink');
      },
    },
  );
  listenForStreamFailureSettled(request, () => {
    settledCalls++;
  });
  try {
    let caught: unknown;
    try {
      await new NodeAdapter().send(request);
    } catch (error) {
      caught = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect((caught as Error).name).toBe('AbortError');
    expect(settledCalls).toBe(0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a cancel from a streamed body's final progress event finds it delivered: the factory signal does not fire over the whole body", async () => {
  const server = http.createServer((req, res) => {
    // With and without a Content-Length: the 100% event is the end's either way.
    res.writeHead(200, req.url === '/sized' ? { 'Content-Length': '4' } : {});
    res.end('body');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  try {
    for (const path of ['/file', '/sized']) {
      let didRunCleanup = false;
      let cancelAnswer: unknown;
      const builder = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${String(address.port)}`,
      }).get(path);
      builder
        .onDownloadProgress((event) => {
          if (event.progress === 1) {
            cancelAnswer = builder.cancel('done');
          }
        })
        .streamResponse((_info, context) => {
          context.signal.addEventListener('abort', () => {
            didRunCleanup = true;
          });
          return new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          });
        });
      await builder.send();

      expect(cancelAnswer).toBeDefined();
      expect(didRunCleanup).toBe(false);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a streamed download the abort takes while its sink is ending reports no 100% progress', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('body');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  const controller = new AbortController();
  const progress: number[] = [];
  let pendingEnd: (() => void) | undefined;
  // A sink still flushing when the abort lands, whose destroy finishes its end cleanly.
  const sink: WritableLike = {
    write: (_chunk, callback) => {
      callback?.(null);
      return true;
    },
    end: (callback) => {
      pendingEnd = () => callback?.();
      setTimeout(() => controller.abort(), 10);
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    destroy: () => {
      pendingEnd?.();
    },
  };
  try {
    let caught: unknown;
    try {
      await new NodeAdapter().send(
        makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
          signal: controller.signal,
          onDownloadProgress: (event) => {
            progress.push(event.progress);
          },
          streamResponse: () => sink,
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).name).toBe('AbortError');
    expect(progress).not.toContain(1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a streamed answer's cookie jar is asked once, even when it throws", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Set-Cookie': 's=1; Path=/' });
    res.end('body');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  let jarCalls = 0;
  class FlakyJar extends CookieJar {
    public override processResponseHeaders(
      ...args: Parameters<CookieJar['processResponseHeaders']>
    ): void {
      jarCalls++;
      if (jarCalls === 1) {
        throw new Error('jar broke');
      }
      super.processResponseHeaders(...args);
    }
  }
  try {
    const builder = new HTTPClient({
      adapter: new NodeAdapter(),
      baseURL: `http://127.0.0.1:${String(address.port)}`,
      cookieJar: new FlakyJar(),
    })
      .get('/file')
      .streamResponse(
        () =>
          new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          }),
      );
    await builder.send();

    expect(jarCalls).toBe(1);
    expect(builder.error?.code).toBe('adapter_error');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an abort while a streamed writable is finishing fires the factory signal', async () => {
  // The body has fully arrived and the adapter is waiting on `end`'s callback, which this
  // writable never calls, so only the abort listener can fire the stream signal.
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '4' });
    res.end('body');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  const controller = new AbortController();
  const ending = Promise.withResolvers<void>();
  let streamSignal: AbortSignal | undefined;
  const writable: WritableLike = {
    write: (_chunk, callback) => {
      callback?.(null);
      return true;
    },
    end: () => {
      ending.resolve();
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    destroy: () => {},
  };
  const pending = new NodeAdapter()
    .send(
      makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
        signal: controller.signal,
        streamResponse: (_info, context) => {
          streamSignal = context.signal;
          return writable;
        },
      }),
    )
    .then(
      (result) => result,
      (error: unknown) => error,
    );
  try {
    await ending.promise;
    controller.abort();
    const result = await pending;
    expect((result as Error).name).toBe('AbortError');
    expect(streamSignal?.aborted).toBe(true);
  } finally {
    controller.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('request header values are converted once, when send() is called', async () => {
  // Converted again at settle time, inside a response callback, a `toString` that throws
  // would be an uncaught exception and the send would never settle.
  const server = http.createServer((_req, res) => {
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test address');
  }
  let conversions = 0;
  const value = {
    toString(): string {
      conversions++;
      if (conversions > 1) {
        throw new Error('converted twice');
      }
      return 'once';
    },
  };
  const accept = ['text/plain'];
  try {
    const pending = new NodeAdapter().send(
      makeAdapterRequest(`http://127.0.0.1:${String(address.port)}/`, {
        headers: { 'x-value': value as unknown as string, accept },
      }),
    );
    accept.push('application/json');
    const res = await pending;
    expect(res.status).toBe(200);
    expect(conversions).toBe(1);
    expect(res.effectiveRequestHeaders?.['x-value']).toBe('once');
    expect(res.effectiveRequestHeaders?.accept).toBe('text/plain');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

class MockClientRequest extends EventEmitter {
  public destroyed = false;
  public headers: Record<string, string> = {};
  public ended = false;
  private _writeImpl: (
    data: string | Buffer | Uint8Array,
    callback?: (error: Error | null | undefined) => void,
  ) => boolean;

  constructor(
    writeImpl: (
      data: string | Buffer | Uint8Array,
      callback?: (error: Error | null | undefined) => void,
    ) => boolean = (_data, callback) => {
      callback?.(null);
      return true;
    },
  ) {
    super();
    this._writeImpl = writeImpl;
  }

  public setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  public getHeaders(): Record<string, string> {
    return { ...this.headers };
  }

  public write(
    data: string | Buffer | Uint8Array,
    callback?: (error: Error | null | undefined) => void,
  ): boolean {
    return this._writeImpl(data, callback);
  }

  public end(): void {
    this.ended = true;
  }

  public destroy(): this {
    this.destroyed = true;
    return this;
  }
}

let separateNodeAdapter: Promise<typeof NodeAdapter> | undefined;

/**
 * `NodeAdapter` from a bundle of its own, with its own copy of every module it imports, as
 * a consumer gets it from `lifecycleion/http-client-node` beside `lifecycleion/http-client`
 * - the entry points are bundled without shared chunks. Imported through a `blob:` URL, so
 * nothing is written to disk. Built once per run.
 */
async function loadSeparatelyBundledNodeAdapter(): Promise<typeof NodeAdapter> {
  separateNodeAdapter ??= (async () => {
    const build = await Bun.build({
      entrypoints: [
        fileURLToPath(new URL('./node-adapter.ts', import.meta.url)),
      ],
      target: 'bun',
      format: 'esm',
    });
    if (!build.success) {
      throw new Error('NodeAdapter could not be bundled for the test');
    }
    const url = URL.createObjectURL(
      new Blob([await build.outputs[0].text()], { type: 'text/javascript' }),
    );
    try {
      const bundled = (await import(url)) as {
        NodeAdapter: typeof NodeAdapter;
      };
      return bundled.NodeAdapter;
    } finally {
      URL.revokeObjectURL(url);
    }
  })();

  return await separateNodeAdapter;
}

class MockIncomingMessage extends EventEmitter {
  public statusCode: number;
  public headers: http.IncomingHttpHeaders;
  public pauseCalls = 0;
  public resumeCalls = 0;

  constructor(
    statusCode = 200,
    headers: http.IncomingHttpHeaders = { 'content-type': 'text/plain' },
  ) {
    super();
    this.statusCode = statusCode;
    this.headers = headers;
  }

  public pause(): void {
    this.pauseCalls++;
  }

  public resume(): void {
    this.resumeCalls++;
  }
}

// ---------------------------------------------------------------------------
// HTTPClient-level tests (primary — reflects real usage)
// ---------------------------------------------------------------------------

describe('NodeAdapter observer request headers', () => {
  test('response observers see adapter-added effective request headers', async () => {
    let capturedAdapterHeaders: Record<string, string | string[]> | undefined;
    let observedHeaders: Record<string, string | string[]> | undefined;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        capturedAdapterHeaders = { ...request.headers };

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
          effectiveRequestHeaders: {
            ...request.headers,
            'content-type': 'multipart/form-data; boundary=test-boundary',
            'content-length': '123',
          },
        });
      },
    };

    const client = new HTTPClient({ adapter });
    client.addResponseObserver((_response, request) => {
      observedHeaders = { ...request.headers };
    });

    const fd = new FormData();
    fd.append('field', 'value');

    await client.post('https://example.com/upload').formData(fd).send();

    expect(capturedAdapterHeaders?.['content-type']).toBeUndefined();
    expect(capturedAdapterHeaders?.['content-length']).toBeUndefined();
    expect(observedHeaders?.['content-type']).toBe(
      'multipart/form-data; boundary=test-boundary',
    );
    expect(observedHeaders?.['content-length']).toBe('123');
  });

  test('cancelled response-stream aborts still pass effective request headers to error observers', async () => {
    let observedHeaders: Record<string, string | string[]> | undefined;
    const controller = new AbortController();

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        const abortError = new Error(
          'Request aborted during response streaming',
        );
        abortError.name = 'AbortError';
        Object.assign(abortError, {
          [RESPONSE_STREAM_ABORT_FLAG]: true,
          [EFFECTIVE_REQUEST_HEADERS_KEY]: {
            ...request.headers,
            'content-type': 'multipart/form-data; boundary=simulated',
            'content-length': '999',
          },
        });

        controller.abort();
        return Promise.reject(abortError);
      },
    };

    const client = new HTTPClient({ adapter });
    client.addErrorObserver((_err, req) => {
      observedHeaders = { ...req.headers };
    });

    const res = await client
      .post('https://example.com/upload')
      .signal(controller.signal)
      .send();

    expect(res.isCancelled).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(observedHeaders?.['content-type']).toBe(
      'multipart/form-data; boundary=simulated',
    );
    expect(observedHeaders?.['content-length']).toBe('999');
  });

  test.each([
    ['the attempt is given up on', false],
    ['the adapter rejects with its signal’s reason', true],
  ])(
    'a cancel whose reason carries sent headers reports none of them when %s',
    async (_label, isReasonRethrown) => {
      const reason = Object.assign(new Error('stop'), {
        [EFFECTIVE_REQUEST_HEADERS_KEY]: { authorization: 'Bearer other' },
      });
      const controller = new AbortController();
      let observedHeaders: Record<string, unknown> | undefined;
      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (request) =>
          new Promise<AdapterResponse>((_resolve, reject) => {
            if (isReasonRethrown) {
              request.signal?.addEventListener('abort', () => {
                reject(request.signal?.reason as Error);
              });
            }
          }),
      };
      const client = new HTTPClient({ adapter });
      client.addErrorObserver((_err, req) => {
        observedHeaders = { ...req.headers };
      });

      const pending = client
        .get('https://example.test/x')
        .signal(controller.signal)
        .send();
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort(reason);
      const response = await pending;

      expect(response.isCancelled).toBe(true);
      expect(observedHeaders).toBeDefined();
      expect(observedHeaders?.authorization).toBeUndefined();
    },
  );

  test('a cancel while an async stream factory sets up reports the request NodeAdapter sent', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('body');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    let observedHeaders: Record<string, unknown> | undefined;

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${port}`,
      });
      client.addErrorObserver((_err, req) => {
        observedHeaders = { ...req.headers };
      });
      const builder = client.get('/stream').streamResponse(async () => {
        builder.cancel('stop');
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        });
      });

      const response = await builder.send();

      expect(response.isCancelled).toBe(true);
      expect(observedHeaders?.host).toBe(`127.0.0.1:${port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('a stream factory that declines reports the request NodeAdapter sent', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('body');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    let observedHeaders: Record<string, unknown> | undefined;

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${port}`,
      });
      client.addErrorObserver((_err, req) => {
        observedHeaders = { ...req.headers };
      });

      const response = await client
        .get('/stream')
        .streamResponse(() => null)
        .send();

      expect(response.isCancelled).toBe(true);
      expect(observedHeaders?.host).toBe(`127.0.0.1:${port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('response-stream aborts without stream metadata are not misclassified as user cancellation', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        const abortError = new Error(
          'Request aborted during response streaming',
        );
        abortError.name = 'AbortError';
        Object.assign(abortError, {
          [RESPONSE_STREAM_ABORT_FLAG]: true,
        });
        return Promise.reject(abortError);
      },
    };

    const client = new HTTPClient({ adapter });
    const builder = client.get('https://example.com/download');
    const res = await builder.send();

    expect(res.isCancelled).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(res.isStreamError).toBe(true);
    expect(builder.error?.code).toBe('stream_response_error');
  });
});

describe('post-header stream aborts report why the retry stopped', () => {
  const policy = {
    strategy: 'fixed' as const,
    maxRetryAttempts: 2,
    delayMS: 1,
  };

  /** Rejects the way NodeAdapter does when a stream aborts after headers. */
  function abortingAdapter(metadata?: {
    status: number;
    headers: Record<string, string | string[]>;
  }): HTTPAdapter {
    return {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        const abortError = new Error(
          'Request aborted during response streaming',
        );
        abortError.name = 'AbortError';
        Object.assign(abortError, {
          [RESPONSE_STREAM_ABORT_FLAG]: true,
          ...(metadata
            ? {
                [STREAM_ABORT_STATUS_KEY]: metadata.status,
                [STREAM_ABORT_HEADERS_KEY]: metadata.headers,
              }
            : {}),
        });

        return Promise.reject(abortError);
      },
    };
  }

  test('names the stream failure when no metadata came back', async () => {
    const client = new HTTPClient({
      adapter: abortingAdapter(),
      retryPolicy: policy,
    });

    const reasons: Array<string | undefined> = [];

    await client
      .get('https://example.com/download')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    // This path throws out of the adapter rather than resolving a response, so
    // it misses the suppression bookkeeping the resolved path does — but it is
    // still a stream failure, and status 0 would otherwise be retryable.
    expect(reasons).toEqual(['stream_error']);
  });

  test('names the stream failure when a real status came back', async () => {
    const client = new HTTPClient({
      adapter: abortingAdapter({ status: 500, headers: {} }),
      retryPolicy: policy,
    });

    const reasons: Array<string | undefined> = [];

    const res = await client
      .get('https://example.com/download')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    expect(res.status).toBe(500);
    expect(reasons).toEqual(['stream_error']);
  });

  test('stores Set-Cookie from the response that then aborted', async () => {
    const jar = new CookieJar();

    const client = new HTTPClient({
      adapter: abortingAdapter({
        status: 200,
        headers: { 'set-cookie': 'session=abc123; Path=/' },
      }),
      cookieJar: jar,
    });

    await client.get('https://example.com/download').send();

    // Headers arrived, so a real response carried this cookie. Dropping it
    // would make the jar depend on whether the failure resolved or threw.
    expect(jar.getCookieHeaderString('https://example.com/next')).toBe(
      'session=abc123',
    );
  });

  test('stores Set-Cookie even when the caller cancelled', async () => {
    const jar = new CookieJar();
    const controller = new AbortController();

    // Cancel at the moment the body read fails, so the headers have already
    // been received and attached — a pre-aborted signal never reaches the
    // adapter at all.
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        controller.abort();

        const abortError = new Error(
          'Request aborted during response streaming',
        );
        abortError.name = 'AbortError';
        Object.assign(abortError, {
          [RESPONSE_STREAM_ABORT_FLAG]: true,
          [STREAM_ABORT_STATUS_KEY]: 200,
          [STREAM_ABORT_HEADERS_KEY]: {
            'set-cookie': 'session=abc123; Path=/',
          },
        });

        return Promise.reject(abortError);
      },
    };

    const client = new HTTPClient({ adapter, cookieJar: jar });

    const res = await client
      .get('https://example.com/download')
      .signal(controller.signal)
      .send();

    // Aborting the body read does not un-receive the headers, and browsers
    // keep these cookies too.
    expect(res.isCancelled).toBe(true);
    expect(jar.getCookieHeaderString('https://example.com/next')).toBe(
      'session=abc123',
    );
  });

  test('ignores stream metadata on an error that was never tagged', async () => {
    const jar = new CookieJar();

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        // Shaped like a tagged response abort, but carrying no marker. Any
        // adapter error could hold these fields by coincidence, and this path
        // writes to the cookie jar.
        const untagged = new Error('ordinary adapter failure');
        Object.assign(untagged, {
          [STREAM_ABORT_STATUS_KEY]: 200,
          [STREAM_ABORT_HEADERS_KEY]: { 'set-cookie': 'injected=evil; Path=/' },
        });

        return Promise.reject(untagged);
      },
    };

    const client = new HTTPClient({ adapter, cookieJar: jar });

    await client.get('https://example.com/thing').send();

    expect(jar.getCookieHeaderString('https://example.com/next')).toBe('');
  });

  test('is absent with no retry policy, since nothing was suppressed', async () => {
    const client = new HTTPClient({ adapter: abortingAdapter() });

    const reasons: Array<string | undefined> = [];

    await client
      .get('https://example.com/download')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    expect(reasons).toEqual([undefined]);
  });
});

describe('NodeAdapter streamResponse factory failures', () => {
  test('a timeout that cuts a started stream stays the outcome when a cleanup listener cancels', async () => {
    // The timeout started the teardown; a cancel its cleanup provokes - the rest of a
    // batch, or the caller's own controller - is no new cause, as fetch, got and axios
    // keep the first. The request is settled from the moment the timer fires, so the
    // cancel answers that it found nothing to cancel.
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '100000' });
      res.write(Buffer.alloc(1024));
      // Then stalls, holding the response open.
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const client = new HTTPClient({
      adapter: new NodeAdapter(),
      baseURL: `http://127.0.0.1:${String(port)}`,
      // Long enough that a slow runner has the headers in, and the stream started,
      // before it fires.
      timeout: 1000,
    });
    const sink = () =>
      new Writable({
        write(_chunk, _encoding, callback): void {
          callback();
        },
      });

    try {
      let cancelled: number | undefined;
      let stateInCleanup: string | undefined;
      const batch = client
        .get('/file')
        .label('batch')
        .streamResponse((_info, context) => {
          context.signal.addEventListener('abort', () => {
            cancelled = client.cancelAllWithLabel('batch', 'batch aborted');
            // Not settled to a reader until it has its response and error.
            stateInCleanup = batch.state;
          });
          return sink();
        });
      const batchResponse = await batch.send();

      expect(batchResponse.status).toBe(200);
      expect(batchResponse.isTimeout).toBe(true);
      expect(batchResponse.isCancelled).toBe(false);
      expect(batch.error?.code).toBe('stream_response_error');
      expect(batch.state).toBe('failed');
      expect(cancelled).toBe(0);
      expect(stateInCleanup).toBe('sending');

      const controller = new AbortController();
      const own = client
        .get('/file')
        .signal(controller.signal)
        .streamResponse((_info, context) => {
          context.signal.addEventListener('abort', () => {
            controller.abort('cleanup');
          });
          return sink();
        });
      const ownResponse = await own.send();

      expect(ownResponse.isTimeout).toBe(true);
      expect(ownResponse.isCancelled).toBe(false);
      expect(own.error?.code).toBe('stream_response_error');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('a stream signal listener that cancels the request does not replace the outcome it was fired for', async () => {
    // The factory's signal fires on a stream failure, and a cleanup listener on it may
    // cancel the request's own controller. Fired before the request settled, that abort
    // would answer first, as a bare `AbortError`, and the real outcome would be lost.
    const net = await import('node:net');

    const server = net.createServer((socket) => {
      socket.on('data', (data: Buffer) => {
        if (socket.writableEnded) {
          return;
        }

        if (data.toString().startsWith('GET /cut')) {
          // Headers and part of the body, then the connection is gone.
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 100\r\nConnection: close\r\n\r\nbody',
          );
          setTimeout(() => socket.destroy(), 10);
          return;
        }

        socket.end(
          'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody',
        );
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };
    const send = (
      path: string,
      factory: (signal: AbortSignal) => unknown,
    ): Promise<AdapterResponse> => {
      const controller = new AbortController();

      return new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}${path}`,
        method: 'GET',
        headers: {},
        signal: controller.signal,
        streamResponse: (_info, context) => {
          context.signal.addEventListener('abort', () => controller.abort());
          return factory(context.signal) as WritableLike;
        },
      });
    };

    try {
      const writeFailure = await send(
        '/data',
        () =>
          new Writable({
            write(_chunk, _encoding, callback): void {
              callback(new Error('disk full'));
            },
          }),
      );
      expect(writeFailure.status).toBe(200);
      expect(writeFailure.isStreamError).toBe(true);
      expect(writeFailure.streamErrorCode).toBe('stream_write_error');

      const thrown = await send('/data', () => {
        throw new Error('factory failure');
      }).catch((error: unknown) => error);
      expect((thrown as Error).message).toBe('factory failure');

      const declined = await send('/data', () => ({
        cancel: true,
        reason: 'not wanted',
      })).catch((error: unknown) => error);
      expect((declined as Error).message).toBe(
        'Request cancelled by streamResponse factory',
      );

      // A connection lost while the factory is still opening its sink.
      const cut = await send(
        '/cut',
        (signal) =>
          new Promise<WritableLike | null>((resolve) => {
            signal.addEventListener('abort', () => resolve(null));
          }),
      );
      expect(cut.status).toBe(200);
      expect(cut.isStreamError).toBe(true);
      expect(cut.streamErrorCode).toBe('stream_response_error');
    } finally {
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    }
  });

  test("the factory is called on the caller's request, not on the adapter's copy", async () => {
    // `send()` reads every member of the request once, into a plain object of its own.
    // Calling `streamResponse` off that copy would hand a class-instance request's method
    // the copy as `this`, so a factory reading its own fields would throw and the
    // download would fail as a setup error.
    const net = await import('node:net');

    const server = net.createServer((socket) => {
      socket.on('data', () => {
        socket.end(
          'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 4\r\n\r\nbody',
        );
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };
    const chunks: Buffer[] = [];

    class Download implements AdapterRequest {
      public readonly requestURL = `http://127.0.0.1:${port}/data`;
      public readonly method = 'GET' as const;
      public readonly headers: Record<string, string> = {};
      private readonly sink = new Writable({
        write(chunk: Buffer, _encoding, callback): void {
          chunks.push(chunk);
          callback();
        },
      });

      public streamResponse(): WritableLike {
        return this.sink;
      }
    }

    try {
      const response = await new NodeAdapter().send(new Download());

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBeFalsy();
      expect(Buffer.concat(chunks).toString()).toBe('body');
    } finally {
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    }
  });

  test('a frozen error from the factory is still classified as non-retryable', async () => {
    // `markStreamFactoryError` tags the error in place so the caller keeps its identity.
    // A frozen error refuses that assignment in strict mode, and falling through untagged
    // is the damaging outcome: the client reads both flags to classify a stream setup
    // failure as non-retryable, so without them the request lands in the generic retry
    // arm and the factory is invoked a second time.
    const net = await import('node:net');

    const server = net.createServer((socket) => {
      socket.on('data', () => {
        socket.end(
          'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 4\r\n\r\nbody',
        );
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };

    let factoryCalls = 0;

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${port}`,
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
      });

      const builder = client.get('/frozen').streamResponse(() => {
        factoryCalls++;

        const frozen: Error = Object.freeze(
          new Error('frozen factory failure'),
        );

        throw frozen;
      });

      const res = await builder.send();

      expect(res.isFailed).toBe(true);
      expect(builder.error?.code).toBe('stream_setup_error');
      // The whole point: not retried.
      expect(factoryCalls).toBe(1);
      // The original survives on the carrier's cause.
      expect(builder.error?.cause?.message).toContain('frozen factory failure');
    } finally {
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    }
  });

  test('a factory return whose then cannot be read fails with the original error', async () => {
    // Matches what `await` rejects with (and RetryRunner's handling of the same return):
    // the getter's own error, not the internal wrapper describing it, so the caller can
    // still identify the failure it raised.
    const net = await import('node:net');

    const server = net.createServer((socket) => {
      socket.on('data', () => {
        socket.end(
          'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 4\r\n\r\nbody',
        );
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };
    const failure = new Error('cannot read factory then');
    let factoryCalls = 0;

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${port}`,
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
      });

      const builder = client.get('/unreadable-then').streamResponse(() => {
        factoryCalls++;
        return {
          get then(): never {
            throw failure;
          },
        } as unknown as Promise<null>;
      });

      const res = await builder.send();

      expect(res.isFailed).toBe(true);
      expect(builder.error?.code).toBe('stream_setup_error');
      expect(builder.error?.cause).toBe(failure);
      expect(factoryCalls).toBe(1);
    } finally {
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    }
  });

  test.each([
    ['undefined', undefined],
    ['a number', 42],
    ['a string', 'download.bin'],
    // Objects that are neither a cancel nor a sink. A primitive-only check would let
    // these through, to fail on the first `write` as a `stream_write_error` on a 200.
    ['an empty object', {}],
    ['a cancel object with cancel: false', { cancel: false }],
    ['an object with write but no end', { write: () => true }],
    ['a function', () => undefined],
  ] as const)(
    'a factory returning %s fails setup without retrying or leaking its connection',
    async (_label, returned) => {
      // A factory that forgot its `return`. It is neither a cancel nor a sink; let
      // through, it would reach the stream pipe, throw there, and be retried as a network
      // error: the factory called once per attempt, each leaving its connection open with
      // the response still streaming in, and its signal would never fire.
      let requests = 0;
      let closedResponses = 0;
      const server = http.createServer((_req, res) => {
        requests++;
        res.on('close', () => {
          closedResponses++;
        });
        res.writeHead(200, { 'Content-Length': '1000' });
        res.write('partial');
      });

      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );

      const { port } = server.address() as { port: number };
      const signals: AbortSignal[] = [];

      try {
        const client = new HTTPClient({
          adapter: new NodeAdapter(),
          baseURL: `http://127.0.0.1:${port}`,
          retryPolicy: { strategy: 'fixed', maxRetryAttempts: 3, delayMS: 1 },
        });

        const builder = client.get('/slow').streamResponse((_info, context) => {
          signals.push(context.signal);
          return returned as unknown as WritableLike;
        });

        const res = await builder.send();

        expect(res.isFailed).toBe(true);
        expect(res.isNetworkError).toBe(false);
        expect(builder.error?.code).toBe('stream_setup_error');
        expect(builder.error?.cause).toBeInstanceOf(TypeError);
        expect(builder.error?.cause?.message).toContain(
          `returned ${typeof returned}`,
        );
        expect(requests).toBe(1);
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(true);

        const deadline = Date.now() + 2000;

        while (closedResponses < requests && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        expect(closedResponses).toBe(1);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  test('streamResponse on other adapters becomes request_setup_error', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        }),
    };

    const client = new HTTPClient({ adapter });
    const finalErrorCodes: string[] = [];
    client.addErrorObserver((error) => {
      finalErrorCodes.push(error.code);
    });

    // Returning null would mean "cancel" on NodeAdapter, but this callback is
    // never reached here. The failure is using streamResponse with a non-node
    // adapter, which the client rejects during request setup.
    const builder = client
      .get('https://example.com/test')
      .streamResponse(() => null);

    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('request_setup_error');
    expect(builder.error?.cause?.message).toMatch(
      /streamResponse.*NodeAdapter/i,
    );
    expect(finalErrorCodes).toEqual(['request_setup_error']);
  });

  test('streamResponse factory throw is not retried and is classified as stream_setup_error', async () => {
    let adapterCalls = 0;
    const retryOutcomes: Array<{ code: string; attempt: number }> = [];
    const finalCodes: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: async (request: AdapterRequest): Promise<AdapterResponse> => {
        adapterCalls++;

        try {
          await request.streamResponse?.(
            {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
              url: request.requestURL,
              attempt: request.attemptNumber ?? 1,
              requestID: request.requestID ?? '',
            },
            { signal: new AbortController().signal },
          );
        } catch (error) {
          const normalized =
            error instanceof Error ? error : new Error(String(error));
          const tagged = normalized as Error &
            Partial<
              Record<
                typeof NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG,
                boolean
              >
            >;
          tagged[NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG] = true;
          Object.assign(normalized, { [STREAM_FACTORY_ERROR_FLAG]: true });
          throw normalized;
        }

        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        };
      },
    };

    const client = new HTTPClient({
      adapter,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 },
    });

    client.addErrorObserver((err) => {
      finalCodes.push(err.code);
    });
    client.addErrorObserver(
      (err, _req, phase) => {
        if (phase.type === 'retry') {
          retryOutcomes.push({ code: err.code, attempt: phase.attempt });
        }
      },
      { phases: ['retry'] },
    );

    const builder = client
      .get('https://example.com/stream')
      .streamResponse(() => {
        throw new Error('factory failed: no space left on device');
      });

    const res = await builder.send();

    expect(adapterCalls).toBe(1);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('stream_setup_error');
    expect(builder.error?.cause?.message).toBe(
      'factory failed: no space left on device',
    );
    expect(finalCodes).toEqual(['stream_setup_error']);
    expect(retryOutcomes).toEqual([]);
  });

  test('streamResponse factory throw passes effective request headers to error observers', async () => {
    let observedHeaders: Record<string, string | string[]> | undefined;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: async (request: AdapterRequest): Promise<AdapterResponse> => {
        try {
          await request.streamResponse?.(
            {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
              url: request.requestURL,
              attempt: request.attemptNumber ?? 1,
              requestID: request.requestID ?? '',
            },
            { signal: new AbortController().signal },
          );
        } catch (error) {
          const normalized =
            error instanceof Error ? error : new Error(String(error));
          const tagged = normalized as Error &
            Partial<
              Record<
                typeof NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG,
                boolean
              >
            >;
          tagged[NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG] = true;
          Object.assign(normalized, { [STREAM_FACTORY_ERROR_FLAG]: true });
          Object.assign(normalized, {
            [EFFECTIVE_REQUEST_HEADERS_KEY]: {
              ...request.headers,
              'content-type': 'multipart/form-data; boundary=simulated',
              'content-length': '999',
            },
          });
          throw normalized;
        }

        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        };
      },
    };

    const client = new HTTPClient({ adapter });
    client.addErrorObserver((_err, req) => {
      observedHeaders = { ...req.headers };
    });

    await client
      .get('https://example.com/stream')
      .streamResponse(() => {
        throw new Error('factory failed');
      })
      .send();

    expect(observedHeaders?.['content-type']).toBe(
      'multipart/form-data; boundary=simulated',
    );
    expect(observedHeaders?.['content-length']).toBe('999');
  });

  test('factory throw on a retry attempt is still stream_setup_error and not retried further', async () => {
    // Attempt 1: adapter returns 503 (retryable) — factory is skipped because
    // status !== 200. Attempt 2: adapter returns 200 and invokes the factory,
    // which throws. Should emit stream_setup_error and stop immediately
    // without a third attempt.
    let adapterCalls = 0;
    const retryStatuses: number[] = [];
    const finalCodes: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: async (request: AdapterRequest): Promise<AdapterResponse> => {
        adapterCalls++;

        if (adapterCalls === 1) {
          return {
            status: 503,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode('{"error":"unavailable"}'),
          };
        }

        // Attempt 2: 200 — invoke the factory
        try {
          await request.streamResponse?.(
            {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
              url: request.requestURL,
              attempt: request.attemptNumber ?? 2,
              requestID: request.requestID ?? '',
            },
            { signal: new AbortController().signal },
          );
        } catch (error) {
          const normalized =
            error instanceof Error ? error : new Error(String(error));
          const tagged = normalized as Error &
            Partial<
              Record<
                typeof NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG,
                boolean
              >
            >;
          tagged[NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG] = true;
          Object.assign(normalized, { [STREAM_FACTORY_ERROR_FLAG]: true });
          throw normalized;
        }

        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        };
      },
    };

    const client = new HTTPClient({
      adapter,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 },
    });

    client.addResponseObserver(
      (response) => {
        retryStatuses.push(response.status);
      },
      { phases: ['retry'] },
    );

    client.addErrorObserver(
      (err) => {
        finalCodes.push(err.code);
      },
      { phases: ['final'] },
    );

    const builder = client
      .get('https://example.com/stream')
      .streamResponse(() => {
        throw new Error('factory failed: no space left on device');
      });

    const res = await builder.send();

    // The 503 on attempt 1 fires the retry response observer — confirms the
    // retry happened and the factory was not invoked on that attempt.
    expect(retryStatuses).toEqual([503]);
    // adapterCalls === 2 confirms attempt 2 ran; factory throw stops it there.
    expect(adapterCalls).toBe(2);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('stream_setup_error');
    expect(builder.error?.cause?.message).toBe(
      'factory failed: no space left on device',
    );
    expect(finalCodes).toEqual(['stream_setup_error']);
  });

  test('stream write failures stay on the failed path even with status 200', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
          body: null,
          isStreamError: true,
          errorCause: new Error('disk full'),
        }),
    };

    const client = new HTTPClient({ adapter });
    const finalErrorCodes: string[] = [];
    client.addErrorObserver((error) => {
      finalErrorCodes.push(error.code);
    });

    const builder = client
      .get('https://example.com/binary')
      .streamResponse(() => {
        throw new Error('unreachable');
      });

    const res = await builder.send();

    expect(res.status).toBe(200);
    expect(res.isStreamError).toBe(true);
    expect(res.isCancelled).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('stream_write_error');
    expect(builder.error?.cause?.message).toBe('disk full');
    expect(finalErrorCodes).toEqual(['stream_write_error']);
  });

  test('resolved stream errors with status 0 are terminal and are not retried', async () => {
    let adapterCalls = 0;
    const retryErrorCodes: string[] = [];
    const finalErrorCodes: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        adapterCalls++;
        return Promise.resolve({
          status: 0,
          headers: {},
          body: null,
          isStreamError: true,
          streamErrorCode: 'stream_response_error',
          errorCause: new Error('stream aborted after headers'),
        });
      },
    };

    const client = new HTTPClient({
      adapter,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 },
    });

    client.addErrorObserver(
      (error) => {
        retryErrorCodes.push(error.code);
      },
      { phases: ['retry'] },
    );
    client.addErrorObserver((error) => {
      finalErrorCodes.push(error.code);
    });

    const builder = client.get('https://example.com/stream');
    const res = await builder.send();

    expect(adapterCalls).toBe(1);
    expect(retryErrorCodes).toEqual([]);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(res.isStreamError).toBe(true);
    expect(builder.error?.code).toBe('stream_response_error');
    expect(finalErrorCodes).toEqual(['stream_response_error']);
  });
});

describe('NodeAdapter.send() — unit branches without server', () => {
  test("a header http.request would refuse is refused in the adapter's words, without Node's error", async () => {
    const secret = 'secret-token';
    const requestSpy = spyOn(http, 'request');
    try {
      for (const [headers, message] of [
        [
          { [`Authorization: Bearer ${secret}`]: 'x' },
          'NodeAdapter refused a header name',
        ],
        [
          { authorization: `Bearer ${secret}\nx` },
          "NodeAdapter refused the value of header 'authorization'",
        ],
      ] as const) {
        const client = new HTTPClient({
          adapter: new NodeAdapter(),
          baseURL: 'http://api.test',
        });
        const builder = client.get('/x', { headers });
        await builder.send();

        expect(builder.error?.code).toBe('adapter_error');
        expect(builder.error?.cause?.message).toBe(message);
        expect(errorText(builder.error)).not.toContain(secret);
      }
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test("a malformed URL is refused without the parser's error, which carries the whole URL", async () => {
    const secret = 'secret-token';
    const outcome = await new NodeAdapter()
      .send({
        requestURL: `http://user:${secret}@exa mple.test/x?token=${secret}`,
        method: 'GET',
        headers: {},
      })
      .then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

    expect(String(outcome?.message)).toBe(
      'NodeAdapter request URL is not a valid absolute URL',
    );
    expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(errorText(outcome)).not.toContain(secret);
  });

  test('a URL on port 0 is refused before anything is sent, rather than sent to the default port', async () => {
    // Node's and Bun's `http` read port 0 as no port at all, and would dial :80 or :443.
    const requestSpies = [spyOn(http, 'request'), spyOn(https, 'request')];
    try {
      for (const [config, requestURL] of [
        [{}, 'http://127.0.0.1:0/x'],
        [{}, 'https://user:pass@api.test:00/x'],
        [{ socketPath: '/tmp/test.sock' }, 'http://localhost:0/x'],
      ] as const) {
        const outcome = await new NodeAdapter(config)
          .send({ requestURL, method: 'POST', headers: {}, body: 'payload' })
          .then(
            () => undefined,
            (error: unknown) => error as Record<PropertyKey, unknown>,
          );

        expect(String(outcome?.message)).toBe(
          'NodeAdapter cannot send a request to port 0',
        );
        expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
      }

      const builder = new HTTPClient({ adapter: new NodeAdapter() }).get(
        'http://127.0.0.1:0/x',
      );
      await builder.send();

      expect(builder.error?.code).toBe('adapter_error');

      for (const spy of requestSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of requestSpies) {
        spy.mockRestore();
      }
    }
  });

  test('a streamResponse that is not a function is refused before anything is sent', async () => {
    // Called only once a 2xx has arrived, such a value would fail a `POST` the server had
    // already applied.
    const requestSpy = spyOn(http, 'request');
    try {
      for (const streamResponse of [true, false, 'x', {}, 1]) {
        const outcome = await new NodeAdapter()
          .send({
            requestURL: 'http://127.0.0.1:1/x',
            method: 'POST',
            headers: {},
            body: 'payload',
            streamResponse: streamResponse as unknown as undefined,
          })
          .then(
            () => undefined,
            (error: unknown) => error as Record<PropertyKey, unknown>,
          );

        expect(outcome).toBeInstanceOf(TypeError);
        expect(String(outcome?.message)).toBe(
          `NodeAdapter streamResponse must be a function (got ${typeof streamResponse})`,
        );
        expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
      }

      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('materializes repeated Cookie headers before calling http.request', async () => {
    const req = new MockClientRequest();
    let capturedOptions: http.RequestOptions | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (options, _callback) => {
        capturedOptions = options as http.RequestOptions;
        queueMicrotask(() => {
          req.emit('error', new Error('stop after options capture'));
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: { cookie: ['session=abc123', 'theme=dark'] },
      });

      expect(capturedOptions?.headers).toMatchObject({
        cookie: 'session=abc123; theme=dark',
      });
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('unix socket requests preserve the URL host for Host header generation', async () => {
    const req = new MockClientRequest();
    let capturedOptions: http.RequestOptions | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (options, _callback) => {
        capturedOptions = options as http.RequestOptions;
        queueMicrotask(() => {
          req.emit('error', new Error('stop after options capture'));
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      await new NodeAdapter({ socketPath: '/tmp/test.sock' }).send({
        requestURL: 'http://example.test:8080/data?x=1',
        method: 'GET',
        headers: {},
      });

      expect(capturedOptions?.socketPath).toBe('/tmp/test.sock');
      expect(capturedOptions?.hostname).toBe('example.test');
      expect(capturedOptions?.port).toBe(8080);
      expect(capturedOptions?.path).toBe('/data?x=1');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a cross-origin redirect hop from a unix socket request is refused, with nothing sent', async () => {
    // The socket is the caller's chosen endpoint, often a local daemon. Kept, the hop would
    // be a request the caller never made against that daemon; dropped, it would leave the
    // daemon for the network, a `307` replaying the body there.
    const requestSpy = spyOn(http, 'request');

    try {
      const failure = await new NodeAdapter({ socketPath: '/tmp/test.sock' })
        .send({
          requestURL: 'http://evil.test/privileged',
          initialURL: 'http://localhost/v1.41/info',
          method: 'GET',
          headers: {},
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      expect(failure).toBeInstanceOf(TypeError);
      expect(String(failure)).toContain(
        'does not follow a redirect to another origin from a socketPath request',
      );
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a same-origin redirect hop keeps the unix socket', async () => {
    const req = new MockClientRequest();
    let capturedOptions: http.RequestOptions | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (options, _callback) => {
        capturedOptions = options as http.RequestOptions;
        queueMicrotask(() => {
          req.emit('error', new Error('stop after options capture'));
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      await new NodeAdapter({ socketPath: '/tmp/test.sock' }).send({
        requestURL: 'http://localhost/v1.41/containers',
        initialURL: 'http://localhost/v1.41/info',
        method: 'GET',
        headers: {},
      });

      expect(capturedOptions?.socketPath).toBe('/tmp/test.sock');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a URL with credentials is refused, nothing sent, unless the request sets Authorization', async () => {
    const requestSpy = spyOn(http, 'request');

    try {
      for (const [requestURL, headers] of [
        ['http://user:hunter2@example.test/data', {}],
        ['http://user@example.test/data', {}],
        ['http://:hunter2@example.test/data', {}],
        ['http://a%E0:b@example.test/data', {}],
        // An empty one sends no credentials, so it does not stand in for them.
        ['http://user:hunter2@example.test/data', { authorization: ' ' }],
      ] as const) {
        const rejection = await new NodeAdapter()
          .send({ requestURL, method: 'GET', headers })
          .then(
            () => undefined,
            (error: unknown) => error,
          );

        expect(rejection).toBeInstanceOf(TypeError);
        expect((rejection as Error).message).toBe(
          'NodeAdapter does not send a URL with credentials (user:pass@). Set an Authorization header instead.',
        );
        expect(
          (rejection as Record<string, unknown>)[
            NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
          ],
        ).toBe(true);
      }

      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test("a URL with credentials goes out without them beside the request's own Authorization", async () => {
    const req = new MockClientRequest();
    let capturedOptions: http.RequestOptions | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (options, _callback) => {
        capturedOptions = options as http.RequestOptions;
        queueMicrotask(() => {
          req.emit('error', new Error('stop after options capture'));
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      await new NodeAdapter().send({
        requestURL: 'http://user:hunter2@example.test/data',
        method: 'GET',
        headers: { Authorization: 'Bearer t' },
      });

      expect(capturedOptions?.auth).toBeUndefined();
      expect(capturedOptions?.hostname).toBe('example.test');
      expect(
        (capturedOptions?.headers as Record<string, string>).Authorization,
      ).toBe('Bearer t');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('literal IPv6 URLs strip brackets before reaching http.request', async () => {
    const req = new MockClientRequest();
    let capturedOptions: http.RequestOptions | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (options, _callback) => {
        capturedOptions = options as http.RequestOptions;
        queueMicrotask(() => {
          req.emit('error', new Error('stop after options capture'));
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      await new NodeAdapter().send({
        requestURL: 'http://[::1]:8080/data?x=1',
        method: 'GET',
        headers: {},
      });

      expect(capturedOptions?.hostname).toBe('::1');
      expect(capturedOptions?.port).toBe(8080);
      expect(capturedOptions?.path).toBe('/data?x=1');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('3xx response resolves detectedRedirectURL for relative locations', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(302, {
      location: '/next',
      'content-type': 'text/plain',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await new NodeAdapter().send({
        requestURL: 'http://example.test/start',
        method: 'GET',
        headers: {},
      });

      expect(result.wasRedirectDetected).toBe(true);
      expect(result.detectedRedirectURL).toBe('http://example.test/next');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('3xx response preserves absolute detectedRedirectURL', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(302, {
      location: 'https://other.test/next',
      'content-type': 'text/plain',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await new NodeAdapter().send({
        requestURL: 'http://example.test/start',
        method: 'GET',
        headers: {},
      });

      expect(result.wasRedirectDetected).toBe(true);
      expect(result.detectedRedirectURL).toBe('https://other.test/next');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('FormData serialization write failure resolves status 0 without a replay claim', async () => {
    const req = new MockClientRequest((_data, callback) => {
      callback?.(new Error('write failed'));
      return true;
    });

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, _callback) => req as unknown as http.ClientRequest,
    );

    try {
      const fd = new FormData();
      fd.append('field', 'value');

      const res = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: fd,
      });

      expect(res.status).toBe(0);
      expect(res.isTransportError).toBe(true);
      // Neither replay signal: delivery is unproven rather than disproven, so
      // the client's method rule decides. A blanket veto here would also stop
      // retrying an idempotent PUT or DELETE.
      expect(res.isRetryable).toBeUndefined();
      expect(res.wasDefinitelyNotSent).toBeUndefined();
      expect(res.errorCause?.message).toBe('write failed');
      expect(req.destroyed).toBe(true);
      expect(req.headers['content-type']).toContain('multipart/form-data');
      expect(req.headers['content-length']).toBeDefined();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('FormData upload abort rejects with AbortError even if a write is in flight', async () => {
    let pendingCallback:
      ((error: Error | null | undefined) => void) | undefined;

    const req = new MockClientRequest((_data, callback) => {
      pendingCallback = callback;
      return true;
    });

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, _callback) => req as unknown as http.ClientRequest,
    );

    try {
      const fd = new FormData();
      fd.append(
        'file',
        new File([new Uint8Array(32 * 1024)], 'upload.bin', {
          type: 'application/octet-stream',
        }),
      );

      const controller = new AbortController();
      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: fd,
        signal: controller.signal,
      });

      expect(pendingCallback).toBeDefined();
      controller.abort();

      // Let the in-flight write finish after the abort to confirm the adapter
      // still classifies the request as cancelled rather than a write failure.
      pendingCallback?.(null);

      let caught: Error | undefined;
      try {
        await sendPromise;
      } catch (error) {
        caught = error as Error;
      }

      expect(caught?.name).toBe('AbortError');
      expect(req.destroyed).toBe(true);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('chunked string body write failure resolves status 0 without a replay claim', async () => {
    const req = new MockClientRequest((_data, callback) => {
      callback?.(new Error('write failed'));
      return true;
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, _callback) => req as unknown as http.ClientRequest,
    );

    try {
      const res = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: 'payload',
      });

      expect(res.status).toBe(0);
      expect(res.isTransportError).toBe(true);
      // Neither replay signal: delivery is unproven rather than disproven, so
      // the client's method rule decides. A blanket veto here would also stop
      // retrying an idempotent PUT or DELETE.
      expect(res.isRetryable).toBeUndefined();
      expect(res.wasDefinitelyNotSent).toBeUndefined();
      expect(res.errorCause?.message).toBe('write failed');
      expect(req.destroyed).toBe(true);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('chunked string body sets Content-Length before writing', async () => {
    const req = new MockClientRequest();
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, _callback) => req as unknown as http.ClientRequest,
    );

    try {
      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: 'payload',
      });

      expect(req.headers['content-length']).toBe(
        Buffer.byteLength('payload').toString(),
      );

      req.emit('error', new Error('stop after header assertion'));
      await sendPromise;
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('chunked Uint8Array body sets Content-Length before writing', async () => {
    const req = new MockClientRequest();
    const body = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, _callback) => req as unknown as http.ClientRequest,
    );

    try {
      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body,
      });

      expect(req.headers['content-length']).toBe(body.byteLength.toString());

      req.emit('error', new Error('stop after header assertion'));
      await sendPromise;
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('chunked body reaches upload progress 1 before the response ends', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/json',
    });
    const uploadEvents: number[] = [];
    let markResponseReady: (() => void) | undefined;
    const responseReady = new Promise<void>((resolve) => {
      markResponseReady = resolve;
    });
    let responseCallback: ((res: http.IncomingMessage) => void) | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        responseCallback = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        return req as unknown as http.ClientRequest;
      },
    );

    req.end = () => {
      req.ended = true;
      queueMicrotask(() => {
        responseCallback?.(res as unknown as http.IncomingMessage);
        markResponseReady?.();
      });
    };

    try {
      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: 'x'.repeat(32 * 1024),
        onUploadProgress: (e) => {
          uploadEvents.push(e.progress);
        },
      });

      await Promise.resolve();
      await Promise.resolve();

      expect(uploadEvents.length).toBeGreaterThan(1);
      expect(uploadEvents[uploadEvents.length - 1]).toBe(1);

      await responseReady;
      res.emit('data', Buffer.from('{"ok":true}'));
      res.emit('end');

      await sendPromise;
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('empty string body still reaches upload progress 1 before the response ends', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/json',
    });
    const uploadEvents: number[] = [];
    let markResponseReady: (() => void) | undefined;
    const responseReady = new Promise<void>((resolve) => {
      markResponseReady = resolve;
    });
    let responseCallback: ((res: http.IncomingMessage) => void) | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        responseCallback = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        return req as unknown as http.ClientRequest;
      },
    );

    req.end = () => {
      req.ended = true;
      queueMicrotask(() => {
        responseCallback?.(res as unknown as http.IncomingMessage);
        markResponseReady?.();
      });
    };

    try {
      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: '',
        onUploadProgress: (e) => {
          uploadEvents.push(e.progress);
        },
      });

      await Promise.resolve();
      await Promise.resolve();

      // Empty explicit bodies still go through the chunked writer path rather
      // than the no-body shortcut, so they need their own terminal 100% event.
      expect(uploadEvents).toEqual([0, 1]);

      await responseReady;
      res.emit('data', Buffer.from('{"ok":true}'));
      res.emit('end');

      await sendPromise;
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('empty Uint8Array body still reaches upload progress 1 before the response ends', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/json',
    });
    const uploadEvents: number[] = [];
    let markResponseReady: (() => void) | undefined;
    const responseReady = new Promise<void>((resolve) => {
      markResponseReady = resolve;
    });
    let responseCallback: ((res: http.IncomingMessage) => void) | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        responseCallback = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        return req as unknown as http.ClientRequest;
      },
    );

    req.end = () => {
      req.ended = true;
      queueMicrotask(() => {
        responseCallback?.(res as unknown as http.IncomingMessage);
        markResponseReady?.();
      });
    };

    try {
      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: new Uint8Array(0),
        onUploadProgress: (e) => {
          uploadEvents.push(e.progress);
        },
      });

      await Promise.resolve();
      await Promise.resolve();

      expect(uploadEvents).toEqual([0, 1]);

      await responseReady;
      res.emit('data', Buffer.from('{"ok":true}'));
      res.emit('end');

      await sendPromise;
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('non-empty Uint8Array body reaches upload progress 1 before the response ends', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/json',
    });
    const uploadEvents: number[] = [];
    let markResponseReady: (() => void) | undefined;
    const responseReady = new Promise<void>((resolve) => {
      markResponseReady = resolve;
    });
    let responseCallback: ((res: http.IncomingMessage) => void) | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        responseCallback = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        return req as unknown as http.ClientRequest;
      },
    );

    req.end = () => {
      req.ended = true;
      queueMicrotask(() => {
        responseCallback?.(res as unknown as http.IncomingMessage);
        markResponseReady?.();
      });
    };

    try {
      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: new Uint8Array(32 * 1024),
        onUploadProgress: (e) => {
          uploadEvents.push(e.progress);
        },
      });

      await Promise.resolve();
      await Promise.resolve();

      expect(uploadEvents.length).toBeGreaterThan(1);
      expect(uploadEvents[uploadEvents.length - 1]).toBe(1);

      await responseReady;
      res.emit('data', Buffer.from('{"ok":true}'));
      res.emit('end');

      await sendPromise;
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('multipart body reaches upload progress 1 before the response ends', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/json',
    });
    const uploadEvents: number[] = [];
    let markResponseReady: (() => void) | undefined;
    const responseReady = new Promise<void>((resolve) => {
      markResponseReady = resolve;
    });
    let responseCallback: ((res: http.IncomingMessage) => void) | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        responseCallback = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        return req as unknown as http.ClientRequest;
      },
    );

    req.end = () => {
      req.ended = true;
      queueMicrotask(() => {
        responseCallback?.(res as unknown as http.IncomingMessage);
        markResponseReady?.();
      });
    };

    try {
      const fd = new FormData();
      fd.append('field', 'value');

      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: fd,
        onUploadProgress: (e) => {
          uploadEvents.push(e.progress);
        },
      });

      await Promise.resolve();
      await Promise.resolve();

      expect(uploadEvents.length).toBeGreaterThan(0);
      expect(uploadEvents[uploadEvents.length - 1]).toBe(1);

      await responseReady;
      res.emit('data', Buffer.from('{"ok":true}'));
      res.emit('end');

      await sendPromise;
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('no-body request reaches upload progress 1 before the response ends', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/json',
    });
    const uploadEvents: number[] = [];
    let responseCallback: ((res: http.IncomingMessage) => void) | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        responseCallback = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        return req as unknown as http.ClientRequest;
      },
    );

    req.end = () => {
      req.ended = true;
      queueMicrotask(() => {
        responseCallback?.(res as unknown as http.IncomingMessage);
      });
    };

    try {
      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        onUploadProgress: (e) => {
          uploadEvents.push(e.progress);
        },
      });

      await Promise.resolve();

      expect(uploadEvents).toEqual([0, 1]);

      res.emit('data', Buffer.from('{"ok":true}'));
      res.emit('end');

      await sendPromise;
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('failed upload can report partial progress before write failure', async () => {
    let writeCount = 0;
    const req = new MockClientRequest((_data, callback) => {
      writeCount++;

      if (writeCount === 1) {
        callback?.(null);
      } else {
        callback?.(new Error('write failed after partial upload'));
      }

      return true;
    });
    const uploadEvents: number[] = [];
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, _callback) => req as unknown as http.ClientRequest,
    );

    try {
      const res = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: 'x'.repeat(32 * 1024),
        onUploadProgress: (e) => {
          uploadEvents.push(e.progress);
        },
      });

      expect(res.status).toBe(0);
      expect(uploadEvents.length).toBeGreaterThan(1);
      expect(uploadEvents[uploadEvents.length - 1]).toBeLessThan(1);
      expect(uploadEvents.some((progress) => progress > 0)).toBe(true);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a Content-Length beside a Transfer-Encoding declares no size, so a body under the limit is delivered', async () => {
    // A lenient parser can hand both over; RFC 9112 §6.3 has the transfer coding win.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'text/plain',
      'transfer-encoding': 'chunked',
      'content-length': '1000000',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('hello'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await new NodeAdapter({ decompress: false }).send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        maxResponseBytes: 1000,
      });

      expect(result.status).toBe(200);
      expect(result.isStreamError).toBeUndefined();
      expect(Buffer.from(result.body as Uint8Array).toString()).toBe('hello');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test.each(['write', 'end'] as const)(
    'a sink whose async %s rejects fails the download as stream_write_error, with no unhandled rejection',
    async (failing) => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
      });
      const failure = new Error('disk full');
      let writes = 0;
      const sink = Object.assign(new EventEmitter(), {
        async write(_chunk: Uint8Array, cb?: (err?: Error | null) => void) {
          const index = ++writes;
          await Promise.resolve();
          if (failing === 'write' && index === 2) {
            throw failure;
          }
          cb?.();
          return true;
        },
        async end(cb?: (err?: Error | null) => void) {
          await Promise.resolve();
          if (failing === 'end') {
            throw failure;
          }
          cb?.();
        },
        destroy() {},
      });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          // The body once the adapter reads it: its `'data'` listener is attached.
          res.on('newListener', (event) => {
            if (event === 'data') {
              setTimeout(() => {
                for (let index = 0; index < 3; index++) {
                  res.emit('data', Buffer.from('chunk'));
                }
                setTimeout(() => res.emit('end'), 5);
              }, 0);
            }
          });
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        const result = await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => sink,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(result.isStreamError).toBe(true);
        expect(result.streamErrorCode).toBe('stream_write_error');
        expect(result.errorCause).toBe(failure);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        requestSpy.mockRestore();
      }
    },
  );

  test.each(['write', 'end'] as const)(
    'a sink whose %s returns a value whose then getter throws fails the download as stream_write_error with that error',
    async (failing) => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
      });
      const failure = new Error('then unreadable');
      const unreadable = {
        get then(): never {
          throw failure;
        },
      };
      const sink = Object.assign(new EventEmitter(), {
        write(_chunk: Uint8Array, cb?: (err?: Error | null) => void) {
          cb?.();
          return failing === 'write' ? unreadable : true;
        },
        end(cb?: (err?: Error | null) => void) {
          cb?.();
          return failing === 'end' ? unreadable : undefined;
        },
        destroy() {},
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          res.on('newListener', (event) => {
            if (event === 'data') {
              setTimeout(() => {
                res.emit('data', Buffer.from('chunk'));
                setTimeout(() => res.emit('end'), 5);
              }, 0);
            }
          });
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        const result = await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => sink,
        });

        expect(result.isStreamError).toBe(true);
        expect(result.streamErrorCode).toBe('stream_write_error');
        expect(result.errorCause).toBe(failure);
      } finally {
        requestSpy.mockRestore();
      }
    },
  );

  const sendToAsyncSink = async (
    sink: object,
    onDownloadProgress?: (event: { loaded: number }) => void,
  ) => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        res.on('newListener', (event) => {
          if (event === 'data') {
            setTimeout(() => {
              res.emit('data', Buffer.from('chunk'));
              res.emit('data', Buffer.from('chunk'));
              res.emit('end');
            }, 0);
          }
        });
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      return await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        signal: AbortSignal.timeout(2000),
        streamResponse: () => sink as never,
        onDownloadProgress,
      });
    } finally {
      requestSpy.mockRestore();
    }
  };

  test.each([
    ['only returns a promise', false],
    ['returns a promise and calls back', true],
  ] as const)(
    'a sink whose write %s reports progress once per chunk as each is written',
    async (_label, isCallingBack) => {
      const loaded: number[] = [];
      const sink = Object.assign(new EventEmitter(), {
        async write(_chunk: Uint8Array, cb?: (err?: Error | null) => void) {
          await Promise.resolve();
          if (isCallingBack) {
            cb?.();
          }
        },
        end(cb?: (err?: Error | null) => void) {
          cb?.();
        },
        destroy() {},
      });

      const result = await sendToAsyncSink(sink, (event) => {
        loaded.push(event.loaded);
      });

      expect(result.isStreamError).toBeUndefined();
      // Two 5-byte chunks, then the end's 100% event.
      expect(loaded).toEqual([5, 10, 10]);
    },
  );

  test.each([
    ['rejects', true],
    ['fulfils', false],
  ] as const)(
    'a download waits on an async write still pending when the response ends, and the write %s',
    async (_label, shouldReject) => {
      const failure = new Error('disk full');
      let didEnd = false;
      const sink = Object.assign(new EventEmitter(), {
        async write() {
          await new Promise((resolve) => setTimeout(resolve, 50));
          if (shouldReject) {
            throw failure;
          }
          return true;
        },
        end(cb?: (err?: Error | null) => void) {
          didEnd = true;
          cb?.();
        },
        destroy() {},
      });

      const result = await sendToAsyncSink(sink);

      // `end` is called only once the write has fulfilled: not over a failed one.
      expect(didEnd).toBe(!shouldReject);
      expect(result.status).toBe(200);
      if (shouldReject) {
        expect(result.isStreamError).toBe(true);
        expect(result.streamErrorCode).toBe('stream_write_error');
        expect(result.errorCause).toBe(failure);
      } else {
        expect(result.isStreamError).toBeUndefined();
      }
    },
  );

  test.each([
    [
      "an async end that hands its callback on fails with the callback's later error",
      {
        async end(cb?: (err?: Error | null) => void) {
          await Promise.resolve();
          setTimeout(() => cb?.(new Error('close failed')), 20);
        },
      },
      'close failed',
    ],
    [
      'an async end whose callback has a default value still waits for that callback',
      {
        async end(cb: (err?: Error | null) => void = () => {}) {
          await Promise.resolve();
          setTimeout(() => cb(new Error('close failed')), 20);
        },
      },
      'close failed',
    ],
    [
      'an end that calls back clean, then rejects the promise it returns, fails with that rejection',
      {
        end(cb?: (err?: Error | null) => void) {
          cb?.();
          return Promise.reject(new Error('flush failed'));
        },
      },
      'flush failed',
    ],
  ])('%s', async (_label, endMember, message) => {
    const sink = Object.assign(new EventEmitter(), {
      write(_chunk: Uint8Array, cb?: (err?: Error | null) => void) {
        cb?.();
        return true;
      },
      ...endMember,
      destroy() {},
    });

    const result = await sendToAsyncSink(sink);

    expect(result.isStreamError).toBe(true);
    expect(result.streamErrorCode).toBe('stream_write_error');
    expect((result.errorCause as Error).message).toBe(message);
  });

  test('buffered response stream error after headers resolves as stream_response_error', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'text/plain',
      'content-length': '3',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('error', new Error('simulated stream error'));
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
      });

      expect(result.status).toBe(200);
      expect(result.isStreamError).toBe(true);
      expect(result.streamErrorCode).toBe('stream_response_error');
      expect(result.body).toBeNull();
      expect(result.errorCause?.message).toBe('Response stream error');
      expect((result.errorCause?.cause as Error | undefined)?.message).toBe(
        'simulated stream error',
      );
      // Not enumerable, as `new Error(message, { cause })` defines it: a spread or
      // `JSON.stringify` of the error does not carry the socket error along.
      expect(Object.keys(result.errorCause as object)).not.toContain('cause');
      expect(JSON.stringify(result.errorCause)).not.toContain('simulated');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('aborted buffered responses settle as stream_response_error', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'text/plain',
      'content-length': '10',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('hello'));
            res.emit('aborted');
            res.emit('close');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
      });

      expect(result.status).toBe(200);
      expect(result.isStreamError).toBe(true);
      expect(result.streamErrorCode).toBe('stream_response_error');
      expect(result.body).toBeNull();
      expect(result.errorCause?.message).toBe('Response stream aborted');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('TLS cert error resolves with status 495 and errorCause set', async () => {
    const certError = Object.assign(new Error('certificate has expired'), {
      code: 'CERT_HAS_EXPIRED',
    });

    const req = new MockClientRequest();
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, _callback) => {
        queueMicrotask(() => {
          req.emit('error', certError);
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const res = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
      });

      expect(res.status).toBe(495);
      expect(res.isTransportError).toBe(true);
      expect(res.errorCause).toBe(certError);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a throwing transport code getter resolves conservatively', async () => {
    const transportError = new Error('socket failed');
    Object.defineProperty(transportError, 'code', {
      get(): never {
        throw new Error('hostile code getter');
      },
    });

    const req = new MockClientRequest();
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, _callback) => {
        queueMicrotask(() => {
          req.emit('error', transportError);
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
      });

      // An unreadable code supplies no proof that the request was never sent,
      // but it must still settle through the ordinary transport-error path.
      // Unproven is reported by omitting the field, never as `false` — the
      // contract is that absence means "not known".
      expect(response.status).toBe(0);
      expect(response.isTransportError).toBe(true);
      expect(response.wasDefinitelyNotSent).toBeUndefined();
      expect('wasDefinitelyNotSent' in response).toBe(false);
      expect(response.errorCause).toBe(transportError);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('HTTPClient treats transport-marked 495 responses as failed requests', async () => {
    const certError = Object.assign(new Error('certificate has expired'), {
      code: 'CERT_HAS_EXPIRED',
    });
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 495,
          isTransportError: true,
          headers: {},
          body: null,
          errorCause: certError,
        }),
    };

    const client = new HTTPClient({ adapter });
    const builder = client.get('https://example.com/data');
    const res = await builder.send();

    expect(res.status).toBe(495);
    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.response?.isFailed).toBe(true);
    expect(builder.error?.code).toBe('network_error');
    expect(builder.error?.cause).toBe(certError);
  });

  test('pre-response transport errors still retry when retry policy allows it', async () => {
    let requestCalls = 0;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        requestCalls++;

        const req = new MockClientRequest();

        if (requestCalls === 1) {
          queueMicrotask(() => {
            req.emit(
              'error',
              Object.assign(new Error('connect ECONNREFUSED'), {
                code: 'ECONNREFUSED',
              }),
            );
          });

          return req as unknown as http.ClientRequest;
        }

        const res = new MockIncomingMessage(200, {
          'content-type': 'application/json',
        });
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('{"ok":true}'));
            res.emit('end');
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const attemptEnds: number[] = [];
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });

      const res = await client
        .get('http://example.test/data')
        .onAttemptEnd((event) => {
          attemptEnds.push(event.status);
        })
        .send<{ ok: boolean }>();

      expect(requestCalls).toBe(2);
      expect(attemptEnds).toEqual([0, 200]);
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('buffered response errors after headers are not retried', async () => {
    let requestCalls = 0;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        requestCalls++;
        const req = new MockClientRequest();
        const res = new MockIncomingMessage(200, {
          'content-type': 'text/plain',
          'content-length': '3',
        });
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('error', new Error('mid-stream boom'));
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });
      const builder = client.get('http://example.test/data');
      const response = await builder.send();

      expect(requestCalls).toBe(1);
      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.isFailed).toBe(true);
      expect(builder.error?.code).toBe('stream_response_error');
      expect(builder.error?.message).toBe('Response download stream failed');
      expect(builder.error?.cause?.message).toBe('Response stream error');
      expect((builder.error?.cause?.cause as Error | undefined)?.message).toBe(
        'mid-stream boom',
      );
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('buffered response timeouts after headers are not retried', async () => {
    let requestCalls = 0;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        requestCalls++;
        const req = new MockClientRequest();
        const res = new MockIncomingMessage(200, {
          'content-type': 'text/plain',
          'content-length': '3',
        });
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });
      const builder = client.get('http://example.test/data').timeout(10);
      const response = await builder.send();

      expect(requestCalls).toBe(1);
      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.isTimeout).toBe(true);
      expect(response.isFailed).toBe(true);
      expect(builder.error?.code).toBe('stream_response_error');
      expect(builder.error?.isTimeout).toBe(true);
      expect(builder.error?.cancelReason).toBeUndefined();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('mid-upload write failures are not retried', async () => {
    let requestCalls = 0;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, _callback) => {
        requestCalls++;
        const req = new MockClientRequest((_data, callback) => {
          callback?.(new Error('write failed'));
          return true;
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });
      const builder = client.post('http://example.test/upload').text('payload');
      const response = await builder.send();

      expect(requestCalls).toBe(1);
      expect(response.status).toBe(0);
      expect(response.isFailed).toBe(true);
      expect(builder.error?.code).toBe('network_error');
      expect(builder.error?.cause?.message).toBe('write failed');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('an idempotent PUT is retried after a body-write failure', async () => {
    let requestCalls = 0;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        requestCalls++;

        if (requestCalls > 1) {
          const req = new MockClientRequest();
          const res = new MockIncomingMessage(200, {
            'content-type': 'application/json',
          });
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;

          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('data', Buffer.from('{"ok":true}'));
              res.emit('end');
            });
          });

          return req as unknown as http.ClientRequest;
        }

        const req = new MockClientRequest((_data, writeCallback) => {
          writeCallback?.(new Error('write failed'));
          return false;
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });

      const response = await client
        .put('http://example.test/doc')
        .text('payload')
        .send();

      // PUT is idempotent, so a half-written body is no reason to stop trying —
      // a blanket veto here would suppress this.
      expect(requestCalls).toBe(2);
      expect(response.status).toBe(200);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a pre-connection error is replayable despite buffered upload progress', async () => {
    let requestCalls = 0;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        requestCalls++;

        if (requestCalls > 1) {
          const req = new MockClientRequest();
          const res = new MockIncomingMessage(200, {
            'content-type': 'application/json',
          });
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;

          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('data', Buffer.from('{"ok":true}'));
              res.emit('end');
            });
          });

          return req as unknown as http.ClientRequest;
        }

        let didEmitError = false;
        const req = new MockClientRequest((_data, writeCallback) => {
          // Body bytes are accepted by the stream before any connection
          // exists, so the upload counter moves even though nothing reached
          // the wire.
          writeCallback?.(null);

          if (!didEmitError) {
            didEmitError = true;
            queueMicrotask(() => {
              req.emit(
                'error',
                Object.assign(new Error('connect ECONNREFUSED'), {
                  code: 'ECONNREFUSED',
                }),
              );
            });
          }

          return true;
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });

      const response = await client
        .post('http://example.test/upload')
        .text('payload')
        .retryNonIdempotentMethods(true)
        .send();

      // The error code proves nothing was delivered, so the buffered-upload
      // veto must not fire and cancel the retry it authorized.
      expect(requestCalls).toBe(2);
      expect(response.status).toBe(200);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('socket errors after partial upload progress are not retried', async () => {
    let requestCalls = 0;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        requestCalls++;

        if (requestCalls > 1) {
          const req = new MockClientRequest();
          const res = new MockIncomingMessage(200, {
            'content-type': 'application/json',
          });
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;

          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('data', Buffer.from('{"ok":true}'));
              res.emit('end');
            });
          });

          return req as unknown as http.ClientRequest;
        }

        let didEmitError = false;
        const req = new MockClientRequest((_data, writeCallback) => {
          writeCallback?.(null);

          if (!didEmitError) {
            didEmitError = true;
            queueMicrotask(() => {
              req.emit(
                'error',
                Object.assign(new Error('socket hang up'), {
                  code: 'ECONNRESET',
                }),
              );
            });
          }

          return true;
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });
      const builder = client.post('http://example.test/upload').text('payload');
      const response = await builder.send();

      expect(requestCalls).toBe(1);
      expect(response.status).toBe(0);
      expect(response.isFailed).toBe(true);
      expect(builder.error?.code).toBe('network_error');
      expect(builder.error?.cause?.message).toBe('socket hang up');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('streamed response error after headers resolves as isStreamError with chained cause', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '3',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    let destroyCalls = 0;
    writable.write = () => true;
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => {
      destroyCalls++;
      return writable;
    };
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('error', new Error('simulated stream error'));
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_response_error');
      expect(response.isStreamed).toBeUndefined();
      expect(response.errorCause?.message).toBe('Response stream error');
      expect((response.errorCause?.cause as Error | undefined)?.message).toBe(
        'simulated stream error',
      );
      expect(destroyCalls).toBe(1);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('one upload-side socket failure after the response is reported once', async () => {
    // A single reset arrives twice: the writer's own per-write `req.once('error', ...)`
    // rejects with it, and this request's `'error'` handler is handed the same error a
    // tick later. Both then rendered it onto the host's `'error'` channel and armed a
    // grace deadline of their own, so one failure read as two.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, { 'content-type': 'text/plain' });
    const failure = new Error('read ECONNRESET');

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('ok'));
            res.emit('end');
            res.emit('close');
            // Both channels, as a real socket reset reaches both.
            req.emit('error', failure);
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    const reports: unknown[] = [];
    const onError = (event: Event): void => {
      reports.push(event);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onError);

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: 'x'.repeat(64 * 1024),
      });

      expect(response.status).toBe(200);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(reports.length).toBe(1);
    } finally {
      globalThis.removeEventListener('error', onError);
      requestSpy.mockRestore();
    }
  });

  test('an upload that fails behind an answer still arriving tears the request down at once, as fetch does', async () => {
    // Parked, so the upload is still going out when it fails.
    const req = new MockClientRequest(() => true);
    const res = Object.assign(
      new MockIncomingMessage(200, { 'content-type': 'text/plain' }),
      {
        complete: false,
        readableLength: 0,
        isPaused: () => false,
      },
    );

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            // The upload fails without the connection, and the response goes on.
            req.emit('error', new Error('upload source failed'));
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    const onError = (event: Event): void => {
      event.preventDefault();
    };

    globalThis.addEventListener('error', onError);

    try {
      const sent = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: 'x'.repeat(64 * 1024),
      });

      await waitUntil(() => req.destroyed);

      res.emit('aborted');
      res.emit('close');
      await sent;
    } finally {
      globalThis.removeEventListener('error', onError);
      requestSpy.mockRestore();
    }
  });

  test('the stall watchdog leaves a writer waiting on a slow source alone', async () => {
    // Progress is bytes the socket accepted, and a writer parked in `Blob.stream()`'s
    // `read()` makes none - so a multipart `File` on a slow disk, with the server already
    // answered, would be destroyed as "stalled" after five seconds of the socket doing
    // nothing wrong. The writer says when it is waiting on the source, and that wait has
    // a grace of its own.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, { 'content-type': 'text/plain' });

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          // The server answers in full while the file is still being read.
          queueMicrotask(() => {
            res.emit('data', Buffer.from('ok'));
            res.emit('end');
            res.emit('close');
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    // `FormData` re-wraps a `Blob`, so a subclass override does not reach the writer; the
    // prototype does. Half the bytes at once, the other half after a gap longer than the
    // socket grace.
    const streamSpy = spyOn(Blob.prototype, 'stream').mockImplementation(
      function (this: Blob) {
        const size = this.size;
        const half = Math.floor(size / 2);

        return new ReadableStream<Uint8Array<ArrayBuffer>>({
          start(controller) {
            controller.enqueue(new Uint8Array(half));
            setTimeout(() => {
              controller.enqueue(new Uint8Array(size - half));
              controller.close();
            }, 6_500);
          },
        });
      },
    );

    try {
      const fd = new FormData();
      fd.append('file', new Blob([new Uint8Array(8)]), 'slow.bin');

      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: fd,
      });

      expect(response.status).toBe(200);

      const outcome = await Promise.race([
        response.requestBodySettled,
        new Promise((resolve) => setTimeout(() => resolve('hung'), 15_000)),
      ]);

      // Completed, not stalled: the upload finished once the source answered.
      expect(outcome).toBeUndefined();
      expect(req.ended).toBe(true);
      expect(req.destroyed).toBe(false);
    } finally {
      streamSpy.mockRestore();
      requestSpy.mockRestore();
    }
  }, 30000);

  for (const [nextDispatch, origin] of [
    ['retry', 'this module'],
    ['retry', 'a separate bundle'],
    ['redirect', 'this module'],
  ] as const) {
    test(`HTTPClient's wait before a ${nextDispatch} leaves a writer waiting on a slow source alone, with a NodeAdapter from ${origin}`, async () => {
      // The client waits for the previous attempt's upload to settle before a retry or a
      // redirect, bounded by the per-attempt timeout as a stall bound on upload progress.
      // A writer parked in `Blob.stream()`'s `read()` makes no progress but has not
      // stalled, and the adapter says so: a multipart `File` on a slow disk - the server
      // having answered `503`, or `307`, early - is sent again once its upload has
      // finished, within the source grace the adapter's own watchdog gives it, rather
      // than failed as a timeout. The client and the adapter are separate entry points,
      // bundled apart, so a `NodeAdapter` from a bundle of its own is heard as well.
      const Adapter =
        origin === 'this module'
          ? NodeAdapter
          : await loadSeparatelyBundledNodeAdapter();
      const requests: MockClientRequest[] = [];
      let wasFirstUploadEndedAtRetry: boolean | undefined;

      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          const req = new MockClientRequest();
          const isFirst = requests.length === 0;

          if (!isFirst) {
            wasFirstUploadEndedAtRetry = requests[0]?.ended;
          }

          requests.push(req);

          const res = new MockIncomingMessage(
            !isFirst ? 200 : nextDispatch === 'retry' ? 503 : 307,
            {
              'content-type': 'text/plain',
              ...(isFirst && nextDispatch === 'redirect'
                ? { location: 'http://example.test/moved' }
                : {}),
            },
          );

          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('data', Buffer.from('ok'));
              res.emit('end');
              res.emit('close');
            });
          });

          return req as unknown as http.ClientRequest;
        },
      );

      // The first upload's file answers half its bytes at once and the rest after a gap
      // well past the per-attempt timeout; the retry's answers at once.
      let streams = 0;
      const streamSpy = spyOn(Blob.prototype, 'stream').mockImplementation(
        function (this: Blob) {
          const size = this.size;
          const half = Math.floor(size / 2);
          const gapMS = streams++ === 0 ? 1_000 : 0;

          return new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
              controller.enqueue(new Uint8Array(half));
              setTimeout(() => {
                controller.enqueue(new Uint8Array(size - half));
                controller.close();
              }, gapMS);
            },
          });
        },
      );

      const reports: unknown[] = [];
      const onError = (event: Event): void => {
        reports.push(event);
        event.preventDefault();
      };

      globalThis.addEventListener('error', onError);

      try {
        const fd = new FormData();
        fd.append('file', new Blob([new Uint8Array(8)]), 'slow.bin');

        const response = await new HTTPClient({
          adapter: new Adapter(),
          timeout: 300,
          followRedirects: nextDispatch === 'redirect',
        })
          .put('http://example.test/upload')
          .formData(fd)
          .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 10 })
          .send();

        expect(response.isTimeout).toBe(false);
        expect(response.status).toBe(200);
        expect(requests).toHaveLength(2);
        expect(response.wasRedirectFollowed).toBe(nextDispatch === 'redirect');
        // Sent again once the first upload had finished, not beside it.
        expect(wasFirstUploadEndedAtRetry).toBe(true);
        expect(requests[0]?.destroyed).toBe(false);
        expect(reports).toHaveLength(0);
      } finally {
        globalThis.removeEventListener('error', onError);
        streamSpy.mockRestore();
        requestSpy.mockRestore();
      }
    });
  }

  for (const source of [
    'empty reads',
    'empty reads answered from microtasks',
    'a read that never answers',
  ] as const) {
    test(`the stall watchdog settles an upload whose source moves nothing at the end of the source grace: ${source}`, async () => {
      // The source grace runs from the first wait since the socket last accepted bytes:
      // reads that come back with nothing - a `stream()` yielding empty chunks - give the
      // socket nothing to accept, and do not keep the source in its grace. And while the
      // writer waits, the watchdog looks again no later than the grace's end, so the
      // outcome is settled there rather than on the next regular look, up to five seconds
      // on. The clock is moved to just short of the grace before the response closes.
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'text/plain',
      });
      const realNow = performance.now.bind(performance);
      let clockOffsetMS = 0;
      const nowSpy = spyOn(performance, 'now').mockImplementation(
        () => realNow() + clockOffsetMS,
      );

      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;

          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            // Answered once the writer is parked on its source.
            setTimeout(() => {
              clockOffsetMS = UPLOAD_SOURCE_STALL_GRACE_MS - 300;
              res.emit('data', Buffer.from('ok'));
              res.emit('end');
              res.emit('close');
            }, 100);
          });

          return req as unknown as http.ClientRequest;
        },
      );

      // A read's timer can outlive the cancel, and a throw from it would fail whichever
      // test is running by then.
      let wasCancelled = false;
      const streamSpy = spyOn(Blob.prototype, 'stream').mockImplementation(
        () =>
          new ReadableStream<Uint8Array<ArrayBuffer>>({
            cancel() {
              wasCancelled = true;
            },
            pull(controller) {
              if (source === 'a read that never answers') {
                return new Promise<void>(() => {});
              }

              if (source === 'empty reads answered from microtasks') {
                controller.enqueue(new Uint8Array(0));
                return;
              }

              return new Promise<void>((resolve) => {
                setTimeout(() => {
                  if (!wasCancelled) {
                    controller.enqueue(new Uint8Array(0));
                  }

                  resolve();
                }, 10);
              });
            },
          }),
      );

      const reports: unknown[] = [];
      const onError = (event: Event): void => {
        reports.push(event);
        event.preventDefault();
      };

      globalThis.addEventListener('error', onError);

      try {
        const fd = new FormData();
        fd.append('file', new Blob([new Uint8Array(8)]), 'stuck.bin');

        const response = await new NodeAdapter().send({
          requestURL: 'http://example.test/upload',
          method: 'POST',
          headers: {},
          body: fd,
        });

        expect(response.status).toBe(200);

        // Inside the regular five-second look, with the grace's end a few hundred
        // milliseconds off.
        const outcome = await Promise.race([
          response.requestBodySettled,
          new Promise<'hung'>((resolve) =>
            setTimeout(() => resolve('hung'), 2_000),
          ),
        ]);

        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toBe(
          'Request body source stopped answering after the response arrived',
        );
        expect(req.destroyed).toBe(true);
        expect(reports).toHaveLength(1);
      } finally {
        globalThis.removeEventListener('error', onError);
        streamSpy.mockRestore();
        requestSpy.mockRestore();
        nowSpy.mockRestore();
      }
    });
  }

  test('an upload a Connection: close answer ends is settled with that reason when its source read ignores the cancel', async () => {
    // The answer ends the upload at once, by destroying the request. A writer parked on a
    // custom `stream()` whose reader ignores `cancel()` never hears of it, so the upload
    // is settled there, as the teardown ends it - not as a stall the watchdog finds a
    // source grace later - and without a report, as the teardown was this adapter's own.
    // On a socket the runtime has ended as the answer asked, and emitting `'close'` when
    // destroyed, as a real request does.
    const req = new MockClientRequest();
    Object.assign(req, {
      socket: { writableEnded: true, destroyed: false },
      destroy() {
        req.destroyed = true;
        queueMicrotask(() => req.emit('close'));
        return req;
      },
    });
    const res = new MockIncomingMessage(200, {
      'content-type': 'text/plain',
      'content-length': '2',
      connection: 'close',
    });
    let wasCancelled = false;
    const streamSpy = spyOn(Blob.prototype, 'stream').mockImplementation(
      () =>
        ({
          getReader: () => ({
            read: () => new Promise<never>(() => {}),
            cancel: () => {
              wasCancelled = true;
              return Promise.resolve();
            },
            releaseLock: () => {},
          }),
        }) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>,
    );
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          // Answered once the writer is parked on its source.
          setTimeout(() => {
            res.emit('data', Buffer.from('ok'));
            res.emit('end');
            res.emit('close');
          }, 100);
        });

        return req as unknown as http.ClientRequest;
      },
    );

    const reports: unknown[] = [];
    const onError = (event: Event): void => {
      reports.push(event);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onError);

    try {
      const fd = new FormData();
      fd.append('file', new Blob([new Uint8Array(8)]), 'stuck.bin');

      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: fd,
      });

      expect(response.status).toBe(200);

      const outcome = await Promise.race([
        response.requestBodySettled,
        new Promise<'hung'>((resolve) =>
          setTimeout(() => resolve('hung'), 2_000),
        ),
      ]);

      expect(wasCancelled).toBe(true);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe(
        'Request body upload ended: the answer closed the connection',
      );
      expect(req.destroyed).toBe(true);
      expect(reports).toHaveLength(0);
    } finally {
      globalThis.removeEventListener('error', onError);
      streamSpy.mockRestore();
      requestSpy.mockRestore();
    }
  });

  test('the stall watchdog leaves an upload of slow reads that each return bytes alone past the source grace', async () => {
    // The source grace runs from the first wait since the socket last accepted bytes, and
    // accepted bytes end that run: a file read slowly, each read answering with bytes the
    // socket takes, is still moving however long its reads add up to. Each read is moved
    // twenty seconds on the clock as it answers, and the response closes - arming the
    // watchdog - once four have, eighty seconds in; four more follow.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, { 'content-type': 'text/plain' });
    const realNow = performance.now.bind(performance);
    let clockOffsetMS = 0;
    const nowSpy = spyOn(performance, 'now').mockImplementation(
      () => realNow() + clockOffsetMS,
    );

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
        });

        return req as unknown as http.ClientRequest;
      },
    );

    let reads = 0;
    const streamSpy = spyOn(Blob.prototype, 'stream').mockImplementation(
      () =>
        new ReadableStream<Uint8Array<ArrayBuffer>>({
          pull(controller) {
            return new Promise<void>((resolve) => {
              setTimeout(() => {
                reads++;
                clockOffsetMS += 20_000;
                controller.enqueue(new Uint8Array(1));

                if (reads === 4) {
                  res.emit('data', Buffer.from('ok'));
                  res.emit('end');
                  res.emit('close');
                }

                if (reads === 8) {
                  controller.close();
                }

                resolve();
              }, 30);
            });
          },
        }),
    );

    const reports: unknown[] = [];
    const onError = (event: Event): void => {
      reports.push(event);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onError);

    try {
      const fd = new FormData();
      fd.append('file', new Blob([new Uint8Array(8)]), 'slow.bin');

      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: fd,
      });

      expect(response.status).toBe(200);

      const outcome = await Promise.race([
        response.requestBodySettled,
        new Promise<'hung'>((resolve) =>
          setTimeout(() => resolve('hung'), 2_000),
        ),
      ]);

      // Completed, not cut: the upload finished once its last read answered.
      expect(clockOffsetMS).toBeGreaterThan(UPLOAD_SOURCE_STALL_GRACE_MS);
      expect(outcome).toBeUndefined();
      expect(req.ended).toBe(true);
      expect(req.destroyed).toBe(false);
      expect(reports).toHaveLength(0);
    } finally {
      globalThis.removeEventListener('error', onError);
      streamSpy.mockRestore();
      requestSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  test('a NodeAdapter from a separate bundle is still a built-in network adapter to the client', async () => {
    // Its `send` is marked on the instance, so the client's copy of the check finds what
    // the adapter's own copy marked, and hands it a byte body uncopied.
    const Adapter = await loadSeparatelyBundledNodeAdapter();
    const adapter = new Adapter();

    expect(Adapter).not.toBe(NodeAdapter);
    expect(isBuiltInNetworkSend(adapter, Reflect.get(adapter, 'send'))).toBe(
      true,
    );
  });

  test('the stall watchdog settles the upload outcome it gives up on', async () => {
    // `endBodyWrite` and `reportWriteErrorAfterResponse` both answer `requestBodySettled`
    // because the writer may never come back to answer it itself. A watchdog that only
    // destroyed the request would answer nothing: a writer parked with no pending
    // callback - inside `Blob.stream()`'s `read()`, or on a `write` that never calls
    // back - has nothing for the destroy to reject, so it never returns to notice, and
    // `await response.requestBodySettled` would wait forever on an upload this has
    // already given up on. That is the exact hang `reportWriteErrorAfterResponse`
    // documents, reached through the other door.
    //
    // A `write` that accepts the chunk and never acknowledges it is the parked writer in
    // its smallest form: `destroy()` on this request emits nothing, exactly as a reader
    // that never yields hands the writer nothing to unblock on.
    const req = new MockClientRequest(() => true);
    const res = new MockIncomingMessage(200, { 'content-type': 'text/plain' });

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          // The server answers in full while the upload is still parked.
          queueMicrotask(() => {
            res.emit('data', Buffer.from('ok'));
            res.emit('end');
            res.emit('close');
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    // The docs promise every late upload failure on the host's `'error'` channel whether
    // or not anyone awaits the promise, and name the watchdog as one of them. Settling
    // the promise alone would make it the one late failure that says nothing else.
    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onError);

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: 'x'.repeat(256 * 1024),
      });

      expect(response.status).toBe(200);

      const outcome = await Promise.race([
        response.requestBodySettled,
        // Two watchdog windows and change: the first re-arms if the opening chunk moved
        // the counter after it was armed. See `UPLOAD_STALL_GRACE_MS`.
        new Promise((resolve) => setTimeout(() => resolve('hung'), 12_000)),
      ]);

      expect(outcome).toBeInstanceOf(Error);
      expect(req.destroyed).toBe(true);

      expect(reports.length).toBe(1);
      expect(reports[0]?.error).toBe(outcome);
    } finally {
      globalThis.removeEventListener('error', onError);
      requestSpy.mockRestore();
    }
  }, 30000);

  // A request that says it closed when it is destroyed, as a real `ClientRequest` does -
  // whether this adapter destroyed it or the peer closed the connection under it.
  class ClosingMockClientRequest extends MockClientRequest {
    public override destroy(): this {
      if (!this.destroyed) {
        this.destroyed = true;
        process.nextTick(() => this.emit('close'));
      }

      return this;
    }
  }

  // One chunk at once, then nothing ever again: a source parked inside `read()`.
  const spyOnStalledBlobStream = (): ReturnType<typeof spyOn> =>
    spyOn(Blob.prototype, 'stream').mockImplementation(function (this: Blob) {
      const half = Math.floor(this.size / 2);

      return new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          controller.enqueue(new Uint8Array(half));
        },
      });
    });

  const raceHung = async <T>(
    promise: Promise<T> | undefined,
    ms: number,
  ): Promise<T | 'hung'> =>
    await Promise.race([
      promise as Promise<T>,
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), ms)),
    ]);

  test('a response torn down while the writer waits on its source settles the upload', async () => {
    // The adapter destroys the request itself here - a body over `maxResponseBytes` - and a
    // writer parked inside `Blob.stream()`'s `read()` has no pending `req.write` for that
    // destroy to reject. Nothing else would wake it, so were the watchdog to stand down
    // on a destroyed request, `requestBodySettled` would never settle - and the client
    // waits on that promise before a retry or redirect.
    const req = new ClosingMockClientRequest();
    const res = new MockIncomingMessage(200, { 'content-type': 'text/plain' });

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        // Once the writer has parked on its source.
        setTimeout(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.alloc(64));
          });
        }, 20);

        return req as unknown as http.ClientRequest;
      },
    );
    const streamSpy = spyOnStalledBlobStream();

    try {
      const fd = new FormData();
      fd.append('file', new Blob([new Uint8Array(8)]), 'stalled.bin');

      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: fd,
        maxResponseBytes: 16,
      });

      expect(response.streamErrorCode).toBe('response_too_large');
      expect(req.destroyed).toBe(true);

      const outcome = await raceHung(response.requestBodySettled, 2_000);

      expect(outcome).toBeInstanceOf(Error);
    } finally {
      streamSpy.mockRestore();
      requestSpy.mockRestore();
    }
  });

  test('a peer that closes while the writer waits on its source settles the upload', async () => {
    // The same parked writer, with the request destroyed from the other side: the server
    // answered in full, with a length that let it keep the connection, and then closed it,
    // which raises no `'error'` at all.
    const req = new ClosingMockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'text/plain',
      'content-length': '2',
    });

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        setTimeout(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('ok'));
            res.emit('end');
            res.emit('close');
            req.destroy();
          });
        }, 20);

        return req as unknown as http.ClientRequest;
      },
    );
    const streamSpy = spyOnStalledBlobStream();
    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onError);

    try {
      const fd = new FormData();
      fd.append('file', new Blob([new Uint8Array(8)]), 'stalled.bin');

      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: fd,
      });

      expect(response.status).toBe(200);

      const outcome = await raceHung(response.requestBodySettled, 2_000);

      expect(outcome).toBeInstanceOf(Error);
      // A late upload failure, on the host channel as every other one is.
      expect(reports.length).toBe(1);
      expect(reports[0]?.error).toBe(outcome);
    } finally {
      globalThis.removeEventListener('error', onError);
      streamSpy.mockRestore();
      requestSpy.mockRestore();
    }
  });

  test('the stall watchdog still bounds a destroyed upload whose writer never hears of it', async () => {
    // A request destroyed with no `'close'` reaching the writer: were the watchdog to
    // stand down on `req.destroyed` with the outcome still open, the source grace it
    // documents would bound nothing. It settles once that grace runs out. The adapter
    // tore this one down itself, so nothing is reported to the host.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, { 'content-type': 'text/plain' });

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        setTimeout(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.alloc(64));
            // The torn-down response closes, which is what arms the watchdog.
            res.emit('close');
          });
        }, 20);

        return req as unknown as http.ClientRequest;
      },
    );
    const streamSpy = spyOnStalledBlobStream();
    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };
    let nowSpy: { mockRestore: () => void } | undefined;

    globalThis.addEventListener('error', onError);

    try {
      const fd = new FormData();
      fd.append('file', new Blob([new Uint8Array(8)]), 'stalled.bin');

      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'POST',
        headers: {},
        body: fd,
        maxResponseBytes: 16,
      });

      expect(response.streamErrorCode).toBe('response_too_large');

      // Past the source grace by the watchdog's first look. See
      // `UPLOAD_SOURCE_STALL_GRACE_MS`.
      const realNow = performance.now();
      nowSpy = spyOn(performance, 'now').mockImplementation(
        () => realNow + 61_000,
      );

      const outcome = await raceHung(response.requestBodySettled, 8_000);

      expect(outcome).toBeInstanceOf(Error);
      expect(reports).toEqual([]);
    } finally {
      nowSpy?.mockRestore();
      globalThis.removeEventListener('error', onError);
      streamSpy.mockRestore();
      requestSpy.mockRestore();
    }
  }, 15000);

  test('a socket error while the streamResponse factory is still opening settles', async () => {
    // The one window where "the response side always settles on its own" is not true.
    // `res`'s own handlers are installed by `streamResponseBody`, which does not run until
    // the factory has resolved - so unhandled, a socket reset during an `await`ed factory
    // would reach nothing at all: the request's `'error'` handler stands down because the
    // headers have already arrived, `res` has no listeners to see it, and the adapter
    // promise would never settle. The caller would hang until its own signal, with no
    // timeout of the adapter's own.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    let destroyCalls = 0;
    writable.write = () => true;
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => {
      destroyCalls++;
      return writable;
    };

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          // Mid-setup, while the factory below is still opening its sink.
          queueMicrotask(() => {
            req.emit('error', new Error('read ECONNRESET'));
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await Promise.race([
        new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));

            return writable;
          },
        }),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 500)),
      ]);

      expect(result).not.toBe('timeout');

      const response = result as AdapterResponse;

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_response_error');
      // Reported as a failure the response side sees during setup is.
      expect(response.errorCause?.message).toBe('Response stream error');
      expect((response.errorCause?.cause as Error | undefined)?.message).toBe(
        'read ECONNRESET',
      );
      expect(req.destroyed).toBe(true);

      // The factory's sink arrives after the request is over, and is closed rather than
      // left open: the stream signal is aborted, which is what the post-await check reads.
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(destroyCalls).toBe(1);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test("an abort before the factory is called is the response's, and the factory is not called", async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '10',
    });
    const controller = new AbortController();
    const baseline = {
      error: res.listenerCount('error'),
      aborted: res.listenerCount('aborted'),
      close: res.listenerCount('close'),
    };
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          // In the microtask the factory is called a turn after.
          controller.abort();
        });
        return req as unknown as http.ClientRequest;
      },
    );
    let factoryCalls = 0;

    try {
      const outcome = await new NodeAdapter()
        .send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          signal: controller.signal,
          streamResponse: () => {
            factoryCalls++;
            return null;
          },
        })
        .then(
          () => undefined,
          (error: unknown) => error as Record<string, unknown> & Error,
        );
      await new Promise<void>((done) => {
        setImmediate(done);
      });

      expect(factoryCalls).toBe(0);
      expect(outcome?.name).toBe('AbortError');
      expect(outcome?.[RESPONSE_STREAM_ABORT_FLAG]).toBe(true);
      expect(outcome?.[STREAM_FACTORY_ERROR_FLAG]).toBeUndefined();
      // The setup's listeners are gone; the one `'close'` left is the response's own,
      // which every request keeps.
      expect({
        error: res.listenerCount('error'),
        aborted: res.listenerCount('aborted'),
        close: res.listenerCount('close'),
      }).toEqual({ ...baseline, close: baseline.close + 1 });
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('aborted streamed responses settle as stream_response_error', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '10',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    let destroyCalls = 0;
    writable.write = () => true;
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => {
      destroyCalls++;
      return writable;
    };
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('12345'));
            res.emit('aborted');
            res.emit('close');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await Promise.race([
        new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        }),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 50)),
      ]);

      expect(result).not.toBe('timeout');

      const response = result as AdapterResponse;
      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_response_error');
      expect(response.errorCause?.message).toBe('Response stream aborted');
      expect(destroyCalls).toBe(1);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('close-only streamed truncation settles as stream_response_error', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '10',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    let destroyCalls = 0;
    writable.write = () => true;
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => {
      destroyCalls++;
      return writable;
    };
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('12345'));
            res.emit('close');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await Promise.race([
        new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        }),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 50)),
      ]);

      expect(result).not.toBe('timeout');

      const response = result as AdapterResponse;
      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_response_error');
      expect(response.errorCause?.message).toBe(
        'Response stream closed before completion',
      );
      expect(destroyCalls).toBe(1);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a claimed writable error emitted again for a later request is reported', async () => {
    // A sink that fails one request through `write`'s callback with a shared error object,
    // then emits that same object as `'error'` after a later request has settled: no
    // caller received it then, so it is reported, as a fresh error would be.
    const shared = new Error('shared boom');
    const writable = new EventEmitter() as unknown as WritableLike;
    let shouldFail = true;

    writable.write = (
      _chunk: Uint8Array,
      callback?: (error?: Error) => void,
    ) => {
      callback?.(shouldFail ? shared : undefined);
      return true;
    };
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => writable;

    const sendOne = async () => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          res.on('newListener', (event) => {
            if (event === 'data') {
              setTimeout(() => {
                res.emit('data', Buffer.from('chunk'));
                res.emit('end');
              }, 0);
            }
          });
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        return await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        });
      } finally {
        requestSpy.mockRestore();
      }
    };

    const first = await sendOne();
    expect(first.errorCause).toBe(shared);

    // Past the window a claim covers.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    shouldFail = false;
    const second = await sendOne();
    expect(second.isStreamError).toBeUndefined();

    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);

    try {
      (writable as unknown as EventEmitter).emit('error', shared);
      await new Promise<void>((done) => {
        setImmediate(done);
      });
    } finally {
      globalThis.removeEventListener('error', onError);
    }

    expect(reports.map((report) => report.error)).toEqual([shared]);
  }, 15000);

  test('a writable error claimed by one sink is reported when another sink emits it', async () => {
    // One sink fails its request through `write`'s callback with a shared error object;
    // a second sink takes a request to success, then emits that same object as `'error'`
    // within the first claim's window. Its caller never received it, so it is reported.
    const shared = new Error('shared boom');
    const makeSink = (shouldFail: boolean): WritableLike => {
      const sink = new EventEmitter() as unknown as WritableLike;

      sink.write = (_chunk: Uint8Array, callback?: (error?: Error) => void) => {
        callback?.(shouldFail ? shared : undefined);
        return true;
      };
      sink.end = (callback?: () => void) => {
        callback?.();
      };
      sink.destroy = () => sink;

      return sink;
    };
    const failing = makeSink(true);
    const healthy = makeSink(false);

    const sendOne = async (writable: WritableLike) => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          res.on('newListener', (event) => {
            if (event === 'data') {
              setTimeout(() => {
                res.emit('data', Buffer.from('chunk'));
                res.emit('end');
              }, 0);
            }
          });
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        return await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        });
      } finally {
        requestSpy.mockRestore();
      }
    };

    const first = await sendOne(failing);
    expect(first.errorCause).toBe(shared);

    const second = await sendOne(healthy);
    expect(second.isStreamError).toBeUndefined();

    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);

    try {
      (healthy as unknown as EventEmitter).emit('error', shared);
      await new Promise<void>((done) => {
        setImmediate(done);
      });
    } finally {
      globalThis.removeEventListener('error', onError);
    }

    expect(reports.map((report) => report.error)).toEqual([shared]);
  }, 15000);

  test('the timer of an earlier claim does not end a later claim on the same writable error', async () => {
    // Two requests fail through `write`'s callback with one shared error object, the
    // second within the first's window. When the first claim's timer fires, the second
    // claim still has most of its own window, so the same object emitted as `'error'`
    // then - the second caller already has it - is not reported.
    const shared = new Error('shared boom');
    const writable = new EventEmitter() as unknown as WritableLike;

    writable.write = (
      _chunk: Uint8Array,
      callback?: (error?: Error) => void,
    ) => {
      callback?.(shared);
      return true;
    };
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => writable;

    const sendOne = async () => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          res.on('newListener', (event) => {
            if (event === 'data') {
              setTimeout(() => {
                res.emit('data', Buffer.from('chunk'));
                res.emit('end');
              }, 0);
            }
          });
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        return await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        });
      } finally {
        requestSpy.mockRestore();
      }
    };

    const first = await sendOne();
    expect(first.errorCause).toBe(shared);

    await new Promise((resolve) => setTimeout(resolve, 600));
    const second = await sendOne();
    expect(second.errorCause).toBe(shared);

    // Past the first claim's window, within the second's.
    await new Promise((resolve) => setTimeout(resolve, 600));

    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);

    try {
      (writable as unknown as EventEmitter).emit('error', shared);
      await new Promise<void>((done) => {
        setImmediate(done);
      });
    } finally {
      globalThis.removeEventListener('error', onError);
    }

    expect(reports).toEqual([]);
  }, 15000);

  test('a second request sharing a writable gets its own absorber window', async () => {
    // One absorber covers every request sharing the writable. Were only the request that
    // *attached* it to schedule the backstop that takes it off, a later request settling
    // near the end of that window would inherit whatever was left of it - which can be no
    // window at all - while `cleanup` has just removed its own `'error'` listener, so the
    // late error the absorber exists for would arrive with nothing attached. Each request
    // that relies on it pushes the deadline out, and an absolute lifetime keeps "pushes
    // it out" from meaning "forever".
    const writable = new EventEmitter() as unknown as WritableLike;

    writable.write = () => true;
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => writable;

    const countErrorListeners = (): number =>
      (writable as unknown as EventEmitter).listenerCount('error');

    const sendOne = async (): Promise<void> => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
        'content-length': '0',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;

          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('end');
            });
          });

          return req as unknown as http.ClientRequest;
        },
      );

      try {
        await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        });
      } finally {
        requestSpy.mockRestore();
      }
    };

    await sendOne();

    // The absorber, with the request's own `onWritableError` already removed by `cleanup`.
    expect(countErrorListeners()).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 800));
    await sendOne();

    // 700 ms after the second request settled, and 1.5 s after the first: the first
    // request's one-second backstop has passed, and the second's has not.
    await new Promise((resolve) => setTimeout(resolve, 700));

    expect(countErrorListeners()).toBe(1);

    // And it does come off - the extension is a new window, not the removal of the bound.
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(countErrorListeners()).toBe(0);
  }, 15000);

  test("a writable emitting a non-Error 'error' still yields an Error cause", async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '5',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    writable.write = () => true;
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => writable;

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            // `WritableLike` declares the listener as taking an `Error`, but the value is
            // whatever the writable emitted, and a hand-written one is under no
            // obligation. Left raw, this would be a route by which a non-`Error` could
            // reach `AdapterResponse.errorCause`, which also declares an `Error`.
            (writable as unknown as EventEmitter).emit('error', 'disk full');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await Promise.race([
        new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        }),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 50)),
      ]);

      expect(result).not.toBe('timeout');

      const response = result as AdapterResponse;

      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_write_error');
      expect(response.errorCause).toBeInstanceOf(Error);
      expect(response.errorCause?.message).toContain('disk full');
      expect((response.errorCause as Error).cause).toBe('disk full');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('synchronous writable.write throws resolve as stream_write_error', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    writable.write = () => {
      throw new Error('sync write boom');
    };
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => writable;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_write_error');
      expect(response.errorCause?.message).toBe('sync write boom');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('synchronous writable.end throws resolve as stream_write_error', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    writable.write = () => true;
    writable.end = () => {
      throw new Error('sync end boom');
    };
    writable.destroy = () => writable;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_write_error');
      expect(response.errorCause?.message).toBe('sync end boom');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a writable that errored without telling end resolves as stream_write_error', async () => {
    // Some runtimes destroy a writable on a failed write and then call `end`'s callback
    // with nothing, so the callback's own argument says the download finished. `errored`
    // is the second signal that says otherwise; ignoring it settles a truncated file as a
    // success, which is the one answer a download must never give.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    writable.write = () => true;
    writable.end = (callback?: (err?: Error | null) => void) => {
      writable.errored = new Error('destroyed mid-write');
      callback?.();
    };
    writable.destroy = () => writable;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_write_error');
      expect(response.errorCause?.message).toBe('destroyed mid-write');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a write that fails only through its callback is a stream_write_error', async () => {
    // The third way a writable can report a failed write, alongside `end`'s callback and
    // `errored`: the callback handed to `write` itself, which `WritableLike` names as a
    // failure channel. Dropping it would settle a truncated download as a success.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    writable.write = (
      _chunk: unknown,
      callback?: (err?: Error | null) => void,
    ) => {
      callback?.(new Error('disk full'));

      return true;
    };
    writable.end = (callback?: (err?: Error | null) => void) => {
      callback?.();
    };
    writable.destroy = () => writable;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_write_error');
      expect(response.errorCause?.message).toBe('disk full');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a synchronous write failure does not pause the settled response', async () => {
    // Nothing obliges `write`'s callback to be asynchronous, so a writable can report a
    // failure through it and *then* return `false` for backpressure. The failure settles
    // the request from inside the `write` call, and `settle` runs `cleanup`, which
    // detaches the `'drain'` listener that undoes a pause - so applying one here would
    // leave the response paused with nothing left able to resume it.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    writable.write = (
      _chunk: unknown,
      callback?: (err?: Error | null) => void,
    ) => {
      callback?.(new Error('disk full'));

      // Backpressure reported after the failure, in the same call.
      return false;
    };
    writable.end = (callback?: (err?: Error | null) => void) => {
      callback?.();
    };
    writable.destroy = () => writable;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_write_error');
      expect(response.errorCause?.message).toBe('disk full');
      // The whole point: no pause was applied after the request settled.
      expect(res.pauseCalls).toBe(0);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a throwing errored accessor costs the signal, not the request', async () => {
    // `errored` is read inside `end`'s callback, which a real stream invokes on a later
    // tick with no `try` above it. An unguarded throw there is an uncaught exception that
    // ends the process, so the read degrades to "no second signal" instead - and the
    // download, which actually succeeded, still resolves as one.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    writable.write = () => true;
    // Deferred, as a real stream defers it: invoking the callback synchronously would put
    // the throw back inside the `try` that wraps the `end` call, which is not the failure
    // being guarded against. On a later tick there is nothing above it to catch.
    writable.end = (callback?: (err?: Error | null) => void) => {
      setImmediate(() => callback?.());
    };
    writable.destroy = () => writable;
    Object.defineProperty(writable, 'errored', {
      get() {
        throw new Error('hostile errored accessor');
      },
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBeFalsy();
      expect(response.streamErrorCode).toBeUndefined();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a sink reporting errored: false streams as a healthy one', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const writable = new EventEmitter() as unknown as WritableLike;
    writable.write = () => true;
    writable.end = (callback?: (err?: Error | null) => void) => {
      setImmediate(() => callback?.());
    };
    writable.destroy = () => writable;
    Object.defineProperty(writable, 'errored', { value: false });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBeFalsy();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('the pending-error listener is absorbed and then released', async () => {
    // Two halves of the same guarantee. A writable torn down by a failed `end` emits its
    // `error` after the request has settled and its listeners are gone, so an absorber is
    // attached to keep that from being an uncaught exception. But `once` only detaches on
    // delivery, and a hand-written `WritableLike` need not emit at all - so on a writable
    // reused across requests the absorbers would pile up until Node warned about a leak.
    const emitter = new EventEmitter();
    const writable = emitter as unknown as WritableLike;
    writable.write = () => true;
    writable.end = () => {
      throw new Error('sync end boom');
    };
    writable.destroy = () => writable;

    const runOnce = async (): Promise<void> => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
        'content-length': '1',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('data', Buffer.from('a'));
              res.emit('end');
            });
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        const response = await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        });

        expect(response.streamErrorCode).toBe('stream_write_error');
      } finally {
        requestSpy.mockRestore();
      }
    };

    await runOnce();

    // Attached while the event may still be on its way, so a late emit is absorbed
    // rather than thrown.
    expect(emitter.listenerCount('error')).toBe(1);
    expect(() => emitter.emit('error', new Error('late boom'))).not.toThrow();

    // Absorbed with `on`, not `once`, so one listener keeps covering the writable
    // instead of standing down after the first error and leaving a sibling's unhandled.
    expect(() => emitter.emit('error', new Error('later boom'))).not.toThrow();
    expect(emitter.listenerCount('error')).toBe(1);

    // Concurrent requests sharing one writable attach one absorber between them, not one
    // each: a dozen failures inside a single turn would otherwise trip Node's listener
    // warning before any removal ran.
    await Promise.all(Array.from({ length: 12 }, async () => await runOnce()));
    expect(emitter.listenerCount('error')).toBe(1);

    // Released a turn after the error was delivered, not a turn after it was attached.
    // A `setImmediate` scheduled at attach time would release it unconditionally, and
    // that lands *before* a real `fs.WriteStream` emits - it closes its fd asynchronously
    // first - so the error it was attached to absorb would arrive to no listener at all
    // and kill the process. Counting from delivery instead keeps the siblings above
    // covered and still bounds the listener's life.
    //
    // *Unless* a later request renewed it in the meantime, which the twelve above did.
    // The deferred release is a guess that nothing further is expected, and a renewal is
    // the evidence that it was wrong: releasing anyway would take the absorber off the
    // very requests that had just been told they were covered by it, and `cleanup` has
    // removed each of their own `onWritableError` - the uncaught `'error'` this exists to
    // prevent, reached from the other side. The renewed backstop below is what bounds it
    // instead.
    await new Promise<void>((done) => {
      setImmediate(done);
    });

    expect(emitter.listenerCount('error')).toBe(1);

    // And it is a bound, not a reprieve: the window the renewals restarted runs out with
    // no further request asking, and the absorber comes off on its own.
    await new Promise<void>((done) => {
      // `PENDING_WRITABLE_ERROR_WINDOW_MS` plus room for the timer, spelled out because
      // the constant is module-private to the adapter.
      setTimeout(done, 1000 + 250);
    });

    expect(emitter.listenerCount('error')).toBe(0);
  });

  test('the pending-error listener is released when the writable closes without erroring', async () => {
    // The other bound. A writable handed a failed write that then never emits the error -
    // a hand-written `WritableLike` is not obliged to - would otherwise keep the absorber,
    // and with it the closure scope of the request it was declared in, for as long as the
    // writable itself lives.
    const emitter = new EventEmitter();
    const writable = emitter as unknown as WritableLike;

    writable.write = (
      _chunk: Uint8Array | string,
      cb?: (error?: Error | null) => void,
    ): boolean => {
      cb?.(new Error('write failed'));

      return true;
    };
    writable.end = (cb?: (error?: Error | null) => void): void => {
      cb?.();
    };
    writable.destroy = () => writable;

    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.streamErrorCode).toBe('stream_write_error');
    } finally {
      requestSpy.mockRestore();
    }

    // No error was ever emitted, so nothing has bounded it yet.
    expect(emitter.listenerCount('error')).toBe(1);

    emitter.emit('close');

    expect(emitter.listenerCount('error')).toBe(0);
  });

  test('a writable with no removal method gets one listener, not one per request', async () => {
    // `off`/`removeListener` are optional on `WritableLike`, and a listener attached to a
    // writable without either could never be removed: the request's own `'drain'` and
    // `'error'` would pile up two per request plus the closure behind each, and an
    // absorber attached there could never be taken back either. Attaching none at all is
    // not the answer, because `'error'` is a channel `WritableLike` documents as
    // sufficient on its own - a sink that reports only that way would settle a truncated
    // download as a success. So one permanent listener per event fans out to whoever is
    // listening now.
    const handlers: ((error: Error) => void)[] = [];
    const track = (event: string, listener: (error: Error) => void): void => {
      if (event === 'error') {
        handlers.push(listener);
      }
    };
    const writable = {
      write: () => true,
      end: () => {
        throw new Error('sync end boom');
      },
      on: (event: string, listener: (error: Error) => void) => {
        track(event, listener);

        return writable;
      },
      once: (event: string, listener: (error: Error) => void) => {
        track(event, listener);

        return writable;
      },
      destroy: () => writable,
    } as unknown as WritableLike;

    const runOnce = async (): Promise<void> => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
        'content-length': '1',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('data', Buffer.from('a'));
              res.emit('end');
            });
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        const response = await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        });

        expect(response.streamErrorCode).toBe('stream_write_error');
      } finally {
        requestSpy.mockRestore();
      }
    };

    await runOnce();

    // One `'error'` listener: the permanent fan-out, and no absorber piled on top of it.
    expect(handlers.length).toBe(1);

    // It still absorbs the error the torn-down writable delivers late, and settles
    // nothing, because the request has already settled. With no request registered
    // behind it, the error is reported through the host error reporter, as the absorber
    // on a writable that can be detached reports it.
    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };
    const lateError = new Error('late boom');

    globalThis.addEventListener('error', onError);

    try {
      expect(() => handlers[0]?.(lateError)).not.toThrow();

      await new Promise<void>((done) => {
        setImmediate(done);
      });
    } finally {
      globalThis.removeEventListener('error', onError);
    }

    expect(reports.length).toBe(1);
    expect(reports[0]?.error).toBe(lateError);

    // And a second request through the same sink adds none: without the fan-out, a reused
    // sink would pay two listeners and a retained request closure for this, every time.
    await runOnce();

    expect(handlers.length).toBe(1);
  });

  test('a writable that gains a removal method mid-request is detached from the fan-out it joined', async () => {
    // Attached while `off` reads as absent, so the request joined the permanent fan-out.
    // Detaching by `off` instead would leave the settled request in that set for good,
    // and a later `'error'` would reach it rather than being reported as unclaimed.
    const handlers: ((error: Error) => void)[] = [];
    let hasOff = false;
    const track = (event: string, listener: (error: Error) => void): void => {
      if (event === 'error') {
        handlers.push(listener);
      }
    };
    const writable = {
      write: () => {
        hasOff = true;
        return true;
      },
      end: () => {
        throw new Error('sync end boom');
      },
      on: (event: string, listener: (error: Error) => void) => {
        track(event, listener);

        return writable;
      },
      once: (event: string, listener: (error: Error) => void) => {
        track(event, listener);

        return writable;
      },
      get off() {
        return hasOff ? () => writable : undefined;
      },
      destroy: () => writable,
    } as unknown as WritableLike;

    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.streamErrorCode).toBe('stream_write_error');
    } finally {
      requestSpy.mockRestore();
    }

    expect(handlers.length).toBe(1);

    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };
    const lateError = new Error('late boom');

    globalThis.addEventListener('error', onError);

    try {
      handlers[0]?.(lateError);

      await new Promise<void>((done) => {
        setImmediate(done);
      });
    } finally {
      globalThis.removeEventListener('error', onError);
    }

    expect(reports.length).toBe(1);
    expect(reports[0]?.error).toBe(lateError);
  });

  test("a writable's listeners are taken back through its remover as it reads when the request settles", async () => {
    // A sink that wraps its `off` mid-request: the request's listeners are taken back
    // through the wrapper, not a method read before it was replaced.
    const removed: string[] = [];
    const writable = {
      write: () => {
        writable.off = (event: string) => {
          removed.push(event);
          return writable;
        };
        return true;
      },
      end: () => {
        throw new Error('sync end boom');
      },
      on: () => writable,
      once: () => writable,
      off: (_event: string) => writable,
      destroy: () => writable,
    };

    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });
    } finally {
      requestSpy.mockRestore();
    }

    expect(removed).toEqual(
      expect.arrayContaining(['drain', 'error', 'close']),
    );
  });

  describe('a sink whose removal method changes between requests', () => {
    const mockResponse = (hasBody: boolean): { restore: () => void } => {
      const spy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const req = new MockClientRequest();
          const res = new MockIncomingMessage(200, {
            'content-type': 'application/octet-stream',
            'content-length': '1',
          });
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            if (hasBody) {
              queueMicrotask(() => {
                res.emit('data', Buffer.from('a'));
                res.emit('end');
              });
            }
          });
          return req as unknown as http.ClientRequest;
        },
      );
      return { restore: () => spy.mockRestore() };
    };

    const reportsOf = async (fire: () => void): Promise<unknown[]> => {
      const reports: unknown[] = [];
      const onError = (event: Event): void => {
        reports.push((event as ErrorEvent).error);
        event.preventDefault();
      };
      globalThis.addEventListener('error', onError);
      try {
        fire();
        await new Promise<void>((done) => {
          setImmediate(done);
        });
      } finally {
        globalThis.removeEventListener('error', onError);
      }
      return reports;
    };

    test('one whose off is deleted mid-request still loses its listeners, and a late error is reported', async () => {
      const listeners = new Map<string, Set<(error?: unknown) => void>>();
      const sink: Record<string, unknown> = {
        write: () => {
          delete sink.off;
          return true;
        },
        end: (callback: () => void) => {
          callback();
        },
        on: (event: string, listener: (error?: unknown) => void) => {
          const set = listeners.get(event) ?? new Set();
          set.add(listener);
          listeners.set(event, set);
          return sink;
        },
        once: () => sink,
        off: (event: string, listener: (error?: unknown) => void) => {
          listeners.get(event)?.delete(listener);
          return sink;
        },
        destroy: () => sink,
      };
      const mock = mockResponse(true);
      try {
        const response = await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => sink as unknown as WritableLike,
        });
        expect(response.status).toBe(200);
      } finally {
        mock.restore();
      }

      // Only the absorber is left listening for an error, and nothing for a drain.
      expect(listeners.get('drain')?.size ?? 0).toBe(0);
      expect(listeners.get('error')?.size).toBe(1);

      const late = new Error('late close');
      const reports = await reportsOf(() => {
        for (const listener of [...(listeners.get('error') ?? [])]) {
          listener(late);
        }
      });
      expect(reports).toEqual([late]);
    });

    test('a fanned-out sink discarded long after its last request still reports a late error', async () => {
      const errorListeners = new Set<(error?: unknown) => void>();
      const sink: Record<string, unknown> = {
        write: () => true,
        end: (callback: () => void) => {
          callback();
        },
        on: (event: string, listener: (error?: unknown) => void) => {
          if (event === 'error') {
            errorListeners.add(listener);
          }
          return sink;
        },
        once: () => sink,
        destroy: () => sink,
      };
      let mock = mockResponse(true);
      try {
        await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => sink as unknown as WritableLike,
        });
      } finally {
        mock.restore();
      }

      // The sink gains a removal method, and the first request's window has long passed.
      sink.off = (_event: string, listener: (error?: unknown) => void) => {
        errorListeners.delete(listener);
        return sink;
      };
      const realNow = performance.now();
      const nowSpy = spyOn(performance, 'now').mockImplementation(
        () => realNow + 60_000,
      );

      try {
        mock = mockResponse(false);
        const controller = new AbortController();
        let release!: () => void;
        const gate = new Promise<void>((done) => {
          release = done;
        });
        try {
          const sent = new NodeAdapter().send({
            requestURL: 'http://example.test/data',
            method: 'GET',
            headers: {},
            signal: controller.signal,
            streamResponse: async () => {
              await gate;
              return sink as unknown as WritableLike;
            },
          });
          await new Promise((done) => setTimeout(done, 0));
          controller.abort();
          await sent.catch(() => undefined);
          release();
          await new Promise((done) => setTimeout(done, 10));
        } finally {
          mock.restore();
        }

        // Discarded unstreamed: the late `'error'` such a sink can still emit (a file it
        // failed to open) is reported, not absorbed silently.
        expect(errorListeners.size).toBe(1);
        const late = new Error('open failed');
        const reports = await reportsOf(() => {
          for (const listener of [...errorListeners]) {
            listener(late);
          }
        });
        expect(reports).toEqual([late]);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  test('the permanent fan-out stops reporting unclaimed errors once the window has passed', async () => {
    // The permanent listener never detaches, so reporting every `'error'` that reaches it
    // with no request registered would put each error a long-lived sink's owner handles
    // itself on the host's global channel, for the life of the writable. It reports
    // within the window a detachable writable's absorber would have, and only absorbs
    // after that.
    const handlers: ((error: Error) => void)[] = [];
    const writable = {
      write: () => true,
      end: () => {
        throw new Error('sync end boom');
      },
      on: (event: string, listener: (error: Error) => void) => {
        if (event === 'error') {
          handlers.push(listener);
        }

        return writable;
      },
      once: () => writable,
      destroy: () => writable,
    } as unknown as WritableLike;

    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(response.streamErrorCode).toBe('stream_write_error');
    } finally {
      requestSpy.mockRestore();
    }

    expect(handlers.length).toBe(1);

    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };
    const realNow = performance.now();
    const nowSpy = spyOn(performance, 'now').mockImplementation(
      () => realNow + 60_000,
    );

    globalThis.addEventListener('error', onError);

    try {
      // Still absorbed - never an uncaught exception - but no longer reported.
      expect(() =>
        handlers[0]?.(new Error('owner handles this one')),
      ).not.toThrow();

      await new Promise<void>((done) => {
        setImmediate(done);
      });
    } finally {
      nowSpy.mockRestore();
      globalThis.removeEventListener('error', onError);
    }

    expect(reports).toEqual([]);
  });

  test('a request settling near the absorber lifetime cap still gets a full window', async () => {
    // Renewing an absorber close to its lifetime cap would give the request only what was
    // left of it - a few milliseconds - so a late error inside the window it relied on
    // would find no listener. Too little left counts as out of lifetime: a fresh absorber
    // is attached.
    const sink = new EventEmitter() as EventEmitter & {
      write: () => boolean;
      end: () => never;
      destroy: () => void;
    };
    sink.write = () => true;
    sink.end = () => {
      throw new Error('sync end boom');
    };
    sink.destroy = () => undefined;

    const runOnce = async (): Promise<void> => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
        'content-length': '1',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('data', Buffer.from('a'));
              res.emit('end');
            });
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        const response = await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => sink,
        });

        expect(response.streamErrorCode).toBe('stream_write_error');
      } finally {
        requestSpy.mockRestore();
      }
    };

    await runOnce();

    // 10 ms of the absorber's 5 s lifetime left when the second request settles.
    const realNow = performance.now();
    const nowSpy = spyOn(performance, 'now').mockImplementation(
      () => realNow + 4990,
    );

    try {
      await runOnce();
    } finally {
      nowSpy.mockRestore();
    }

    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);

    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      // An `EventEmitter` throws an `'error'` nobody listens for.
      expect(() =>
        sink.emit('error', new Error('late close failure')),
      ).not.toThrow();
      await new Promise<void>((done) => {
        setImmediate(done);
      });
    } finally {
      globalThis.removeEventListener('error', onError);
    }

    expect(reports.map((event) => (event.error as Error).message)).toEqual([
      'late close failure',
    ]);
  });

  const failedSink = (): Writable => {
    const sink = new Writable({
      write: (_chunk, _encoding, done) => done(),
    });
    sink.destroy(new Error('sink failed at open'));
    return sink;
  };

  test.each([
    ['a synchronous', failedSink],
    // Failed before its first `await`, so before the adapter could have it.
    [
      'an async (failed at once)',
      async () => await Promise.resolve(failedSink()),
    ],
    [
      'an async (failed before a microtask await)',
      async () => {
        const sink = failedSink();
        await Promise.resolve();
        return sink;
      },
    ],
  ] as const)(
    'a sink %s factory returns already failing settles with its error, not an uncaught one',
    async (_label, makeSink) => {
      // A stream destroyed with an error emits it on a `nextTick`, which would run ahead
      // of the adapter's listener were the factory called from the response event's own
      // turn.
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
        'content-length': '1',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          setImmediate(() => {
            cb?.(res as unknown as http.IncomingMessage);
            setImmediate(() => {
              res.emit('data', Buffer.from('a'));
              res.emit('end');
            });
          });
          return req as unknown as http.ClientRequest;
        },
      );
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown): void => {
        uncaught.push(error);
      };
      process.on('uncaughtException', onUncaught);

      try {
        const response = await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: makeSink,
        });
        await new Promise<void>((done) => {
          setImmediate(done);
        });

        expect(uncaught).toEqual([]);
        expect(response.streamErrorCode).toBe('stream_write_error');
        expect(response.errorCause?.message).toBe('sink failed at open');
      } finally {
        process.off('uncaughtException', onUncaught);
        requestSpy.mockRestore();
      }
    },
  );

  test('a sink with no listener-removal method handed over already failing has its error absorbed', async () => {
    // It settles before `streamResponseBody` attaches its listeners, and it has no `off`
    // or `removeListener` for the bounded absorber, so the permanent fan-out listener
    // covers the error it emits on a `nextTick`.
    const inner = new Writable({
      write: (_chunk, _encoding, done) => done(),
    });
    const sink: WritableLike = {
      write: (chunk: Uint8Array, callback?: (error?: Error | null) => void) =>
        inner.write(chunk, callback),
      end: (callback?: () => void) => {
        inner.end(callback);
        return sink;
      },
      on(event: 'drain' | 'error' | 'close', listener: () => void) {
        inner.on(event, listener);
        return sink;
      },
      once(event: 'drain' | 'error' | 'close', listener: () => void) {
        inner.once(event, listener);
        return sink;
      },
      destroy: () => {
        inner.destroy();
      },
      get errored() {
        return inner.errored;
      },
    } as unknown as WritableLike;
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '1',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        setImmediate(() => {
          cb?.(res as unknown as http.IncomingMessage);
        });
        return req as unknown as http.ClientRequest;
      },
    );
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on('uncaughtException', onUncaught);

    try {
      const response = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => {
          inner.destroy(new Error('open failed'));
          return sink;
        },
      });
      await new Promise<void>((done) => {
        setImmediate(done);
      });

      expect(uncaught).toEqual([]);
      expect(response.streamErrorCode).toBe('stream_write_error');
      expect(response.errorCause?.message).toBe('open failed');
      expect(inner.listenerCount('error')).toBe(1);
    } finally {
      process.off('uncaughtException', onUncaught);
      requestSpy.mockRestore();
    }
  });

  test('a sink destroyed with no error before it is handed an empty body fails the download as a write error', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '0',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        setImmediate(() => {
          cb?.(res as unknown as http.IncomingMessage);
          // Ended once the adapter listens, so the sink is what the download waits on.
          const endWhenListened = (): void => {
            if (res.listenerCount('end') > 0) {
              res.emit('end');
              return;
            }
            setImmediate(endWhenListened);
          };
          setImmediate(endWhenListened);
        });
        return req as unknown as http.ClientRequest;
      },
    );
    let guard: ReturnType<typeof setTimeout> | undefined;

    try {
      const sending = new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: async () => {
          const sink = new Writable({
            write: (_chunk, _encoding, done) => done(),
          });
          sink.destroy();
          await new Promise<void>((done) => {
            setImmediate(done);
          });
          return sink;
        },
      });
      const response = await Promise.race([
        sending,
        new Promise<'pending'>((done) => {
          guard = setTimeout(() => done('pending'), 1000);
        }),
      ]);

      expect(response).not.toBe('pending');
      const settled = response as Awaited<typeof sending>;
      expect(settled.streamErrorCode).toBe('stream_write_error');
      expect(settled.errorCause?.message).toBe(
        'Writable was destroyed before the response body was written to it',
      );
    } finally {
      clearTimeout(guard);
      requestSpy.mockRestore();
    }
  });

  test('a refused removal keeps the absorber tracked instead of stacking another', async () => {
    // The removal method is caller code and can refuse. When it does, the absorber is
    // still attached, so its bookkeeping is kept rather than dropped - dropping it would
    // let the next failure add a second listener on top of one that never came off.
    let errorListeners = 0;
    const writable = {
      write: () => true,
      end: () => {
        throw new Error('sync end boom');
      },
      on: (event: string) => {
        if (event === 'error') {
          errorListeners++;
        }

        return writable;
      },
      once: () => writable,
      off: () => {
        throw new Error('this writable refuses removals');
      },
      destroy: () => writable,
    } as unknown as WritableLike;

    const runOnce = async (): Promise<void> => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
        'content-length': '1',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('data', Buffer.from('a'));
              res.emit('end');
            });
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        const response = await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        });

        expect(response.streamErrorCode).toBe('stream_write_error');
      } finally {
        requestSpy.mockRestore();
      }
    };

    await runOnce();

    // The request's own listener plus one absorber.
    expect(errorListeners).toBe(2);

    await new Promise<void>((done) => {
      setImmediate(done);
    });

    // Three more failures on the same writable. The refused removal left the absorber
    // attached and tracked, so each of these skips attaching a second one and only the
    // per-request listener is added.
    await runOnce();
    await runOnce();
    await runOnce();

    await new Promise<void>((done) => {
      setImmediate(done);
    });

    expect(errorListeners).toBe(5);
  });

  test.each(hostileRejections)(
    'stream factory adopts %s',
    async (_label, make) => {
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          queueMicrotask(() =>
            (
              callback as ((response: http.IncomingMessage) => void) | undefined
            )?.(res as unknown as http.IncomingMessage),
          );
          return req as unknown as http.ClientRequest;
        },
      );
      const failure = new Error('hostile factory failure');
      try {
        const error = await new NodeAdapter()
          .send({
            requestURL: 'http://example.test/data',
            method: 'GET',
            headers: {},
            signal: AbortSignal.timeout(100),
            streamResponse: () => make(failure),
          })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        // On a fresh carrier, with the factory's own error as its cause.
        expect((error as Error).cause).toBe(failure);
      } finally {
        requestSpy.mockRestore();
      }
    },
  );

  test('async streamResponse factory rejection rejects the promise', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '3',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      let caught: Error | undefined;

      try {
        await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: async () => {
            // Simulate some async work before throwing
            await new Promise((resolve) => setTimeout(resolve, 10));
            throw new Error('factory async rejection');
          },
        });
      } catch (error) {
        caught = error as Error;
      }

      expect(caught?.message).toContain('factory async rejection');
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('async streamResponse factory destroys late writable after abort', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '3',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
        });
        return req as unknown as http.ClientRequest;
      },
    );

    let wasDestroyed = false;
    const writable: WritableLike = {
      write: () => true,
      end: () => {},
      on: () => writable,
      once: () => writable,
      destroy: () => {
        wasDestroyed = true;
      },
    };

    const controller = new AbortController();

    try {
      const promise = new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        signal: controller.signal,
        streamResponse: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return writable;
        },
      });

      // Let the response reach the factory, so the abort lands during its setup.
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort();

      let caught: Error | undefined;

      try {
        await promise;
      } catch (error) {
        caught = error as Error;
      }

      expect(caught?.message).toContain('Request aborted');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(wasDestroyed).toBe(true);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a late writable with no removal method reports an error it emits after being discarded', async () => {
    // The writable an async factory hands back after the request was aborted is destroyed
    // with a listener attached first. On a writable with no `off`/`removeListener`, that
    // listener is the permanent fan-out - registered into and at once deregistered from -
    // and an `'error'` reaching it with nothing registered must be reported, as the
    // absorber on a detachable writable reports it, not dropped without a trace.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '3',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
        });
        return req as unknown as http.ClientRequest;
      },
    );

    const errorHandlers: ((error: Error) => void)[] = [];
    let wasDestroyed = false;
    const writable = {
      write: () => true,
      end: () => {},
      on: (event: string, listener: (error: Error) => void) => {
        if (event === 'error') {
          errorHandlers.push(listener);
        }

        return writable;
      },
      once: () => writable,
      destroy: () => {
        wasDestroyed = true;
      },
    } as unknown as WritableLike;

    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onError);

    const controller = new AbortController();
    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((resolve) => {
      releaseFactory = resolve;
    });

    try {
      const promise = new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        signal: controller.signal,
        streamResponse: async () => {
          await factoryGate;
          return writable;
        },
      });

      // Let the response reach the factory, so the abort lands during its setup.
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort();

      let caught: Error | undefined;

      try {
        await promise;
      } catch (error) {
        caught = error as Error;
      }

      expect(caught?.message).toContain('Request aborted');

      releaseFactory();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(wasDestroyed).toBe(true);
      expect(errorHandlers.length).toBe(1);

      // The failed `open` a destroyed `createWriteStream()` emits regardless.
      const lateError = new Error('ENOENT on open');

      expect(() => errorHandlers[0]?.(lateError)).not.toThrow();

      await new Promise<void>((done) => {
        setImmediate(done);
      });

      expect(reports.length).toBe(1);
      expect(reports[0]?.error).toBe(lateError);
    } finally {
      globalThis.removeEventListener('error', onError);
      requestSpy.mockRestore();
    }
  });

  test('timeout while async streamResponse factory is pending becomes stream_setup_error', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '3',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });

      const builder = client
        .get('http://example.test/data')
        .timeout(5)
        .streamResponse(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return makeMemoryWritable().stream;
        });

      const res = await builder.send();

      // The answer the factory was called for, carried through its setup failure.
      expect(res.status).toBe(200);
      expect(res.isFailed).toBe(true);
      expect(res.isTimeout).toBe(true);
      expect(builder.attemptCount).toBe(1);
      expect(builder.error?.code).toBe('stream_setup_error');
      expect(builder.error?.isRetriesExhausted).toBe(false);
      expect(builder.error?.cancelReason).toBeUndefined();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('response stream errors after headers are not retried once streaming starts', async () => {
    let adapterCalls = 0;
    const stream = new EventEmitter() as unknown as WritableLike;
    const writtenChunks: string[] = [];

    stream.write = (chunk: Uint8Array | string) => {
      writtenChunks.push(Buffer.from(chunk).toString('utf8'));
      return true;
    };
    stream.end = (callback?: () => void) => {
      callback?.();
    };
    stream.destroy = () => stream;

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        adapterCalls++;
        const req = new MockClientRequest();
        const res = new MockIncomingMessage(200, {
          'content-type': 'application/octet-stream',
          'content-length': '3',
        });

        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
            res.emit('error', new Error('mid-stream boom'));
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });
      const builder = client
        .get('http://example.test/data')
        .streamResponse(() => stream);
      const response = await builder.send();

      expect(adapterCalls).toBe(1);
      expect(writtenChunks).toEqual(['a']);
      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.isFailed).toBe(true);
      expect(builder.error?.code).toBe('stream_response_error');
      expect(builder.error?.message).toBe('Response download stream failed');
      expect(builder.error?.cause?.message).toBe('Response stream error');
      expect((builder.error?.cause?.cause as Error | undefined)?.message).toBe(
        'mid-stream boom',
      );
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('abort during active response streaming destroys the request and stops later writes', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '3',
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
          });
          queueMicrotask(() => {
            res.emit('data', Buffer.from('b'));
          });
          queueMicrotask(() => {
            res.emit('end');
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    const controller = new AbortController();
    const writtenChunks: string[] = [];
    let wasWritableDestroyed = false;

    const writable: WritableLike = {
      write(chunk: Uint8Array | string) {
        if (wasWritableDestroyed) {
          return false;
        }

        writtenChunks.push(Buffer.from(chunk).toString('utf8'));
        controller.abort();
        return true;
      },
      end(callback?: () => void) {
        callback?.();
      },
      on() {
        return writable;
      },
      once() {
        return writable;
      },
      destroy() {
        wasWritableDestroyed = true;
      },
    };

    try {
      const sendPromise = new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        signal: controller.signal,
        streamResponse: () => writable,
      });

      let caught: Error | undefined;

      try {
        await sendPromise;
      } catch (error) {
        caught = error as Error;
      }

      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(caught?.message).toBe('Request aborted during response streaming');
      expect(req.destroyed).toBe(true);
      expect(wasWritableDestroyed).toBe(true);
      expect(writtenChunks).toEqual(['a']);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('streaming timeouts after headers are not retried', async () => {
    let adapterCalls = 0;
    const stream = new EventEmitter() as unknown as WritableLike;
    const writtenChunks: string[] = [];

    stream.write = (chunk: Uint8Array | string) => {
      writtenChunks.push(Buffer.from(chunk).toString('utf8'));
      return true;
    };
    stream.end = (callback?: () => void) => {
      callback?.();
    };
    stream.destroy = () => stream;

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        adapterCalls++;
        const req = new MockClientRequest();
        const res = new MockIncomingMessage(200, {
          'content-type': 'application/octet-stream',
          'content-length': '3',
        });

        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('a'));
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });
      const builder = client
        .get('http://example.test/data')
        .timeout(10)
        .streamResponse(() => stream);
      const response = await builder.send();

      expect(adapterCalls).toBe(1);
      expect(writtenChunks).toEqual(['a']);
      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.isTimeout).toBe(true);
      expect(response.isFailed).toBe(true);
      expect(builder.error?.code).toBe('stream_response_error');
      expect(builder.error?.isTimeout).toBe(true);
      expect(builder.error?.cancelReason).toBeUndefined();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('streamed response backpressure pauses until drain then resumes', async () => {
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '3',
    });
    let writeCalls = 0;
    const writable = new EventEmitter() as unknown as WritableLike;
    writable.write = () => {
      writeCalls++;
      return false;
    };
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => writable;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('abc'));
            queueMicrotask(() => {
              (writable as unknown as EventEmitter).emit('drain');
              res.emit('end');
            });
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(result.status).toBe(200);
      expect(result.isStreamed).toBe(true);
      expect(writeCalls).toBe(1);
      expect(res.pauseCalls).toBe(1);
      expect(res.resumeCalls).toBe(1);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['0', 0],
  ] as const)(
    'a sink whose write returns %s is not paused for backpressure',
    async (_label, returned) => {
      // Only `false` is backpressure, as `pipe()` reads it: a hand-written sink that
      // returns nothing emits no `'drain'`, and a pause would hold the download until
      // the caller's signal.
      const req = new MockClientRequest();
      const res = new MockIncomingMessage(200, {
        'content-type': 'application/octet-stream',
        'content-length': '6',
      });
      const written: Buffer[] = [];
      const writable = new EventEmitter() as unknown as WritableLike;
      writable.write = ((chunk: Buffer) => {
        written.push(chunk);
        return returned;
      }) as unknown as WritableLike['write'];
      writable.end = (callback?: () => void) => {
        callback?.();
      };
      writable.destroy = () => writable;
      const requestSpy = spyOn(http, 'request').mockImplementation(
        (_options, callback) => {
          const cb = callback as
            ((res: http.IncomingMessage) => void) | undefined;
          queueMicrotask(() => {
            cb?.(res as unknown as http.IncomingMessage);
            queueMicrotask(() => {
              res.emit('data', Buffer.from('abc'));
              res.emit('data', Buffer.from('def'));
              res.emit('end');
            });
          });
          return req as unknown as http.ClientRequest;
        },
      );

      try {
        const result = await new NodeAdapter().send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        });

        expect(result.isStreamed).toBe(true);
        expect(Buffer.concat(written).toString()).toBe('abcdef');
        expect(res.pauseCalls).toBe(0);
      } finally {
        requestSpy.mockRestore();
      }
    },
  );

  test('a sink whose drain listener cannot be attached is not paused for backpressure', async () => {
    // Its `on('drain', ...)` threw, so nothing would ever resume a paused response.
    const req = new MockClientRequest();
    const res = new MockIncomingMessage(200, {
      'content-type': 'application/octet-stream',
      'content-length': '6',
    });
    const written: Buffer[] = [];
    class DrainlessSink extends EventEmitter {
      public override on(
        event: string | symbol,
        listener: (...args: unknown[]) => void,
      ): this {
        if (event === 'drain') {
          throw new Error('no drain here');
        }
        return super.on(event, listener);
      }
    }
    const writable = new DrainlessSink() as unknown as WritableLike;
    writable.write = (chunk) => {
      written.push(chunk as Buffer);
      return false;
    };
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => writable;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;
        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('abc'));
            res.emit('data', Buffer.from('def'));
            res.emit('end');
          });
        });
        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const result = await new NodeAdapter().send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(result.isStreamed).toBe(true);
      expect(Buffer.concat(written).toString()).toBe('abcdef');
      expect(res.pauseCalls).toBe(0);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a writable that fails after a successful stream does not kill the process', async () => {
    // `cleanup` removes this request's own `onWritableError` on *every* settle path, so
    // were only the `write`/`end` failure paths to ask for the shared absorber, the
    // ordinary success path would leave the writable with no `'error'` listener at all. A
    // real `fs.WriteStream` closes its descriptor asynchronously *after* `'finish'`, so
    // streaming a 200 to a file and then having `fs.close(fd)` fail with `EIO` or
    // `ENOSPC` emits `'error'` into exactly that gap: an uncaught exception, from the
    // stream failure this adapter had already reported correctly.
    const writable = new EventEmitter() as EventEmitter & WritableLike;
    writable.write = () => true;
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => {};

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const req = new MockClientRequest();
        const res = new MockIncomingMessage(200, {
          'content-type': 'application/octet-stream',
          'content-length': '3',
        });
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('abc'));
            res.emit('end');
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const adapter = new NodeAdapter();

      const result = await adapter.send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      expect(result.isStreamed).toBe(true);

      // The descriptor's asynchronous close fails, a turn after everything settled.
      expect(() =>
        writable.emit('error', new Error('ENOSPC on close')),
      ).not.toThrow();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('the absorber lets go of a writable that never closes', async () => {
    // The absorber is attached to the *caller's* writable, and a writable handed to
    // `streamResponse` may well outlive the request without ever emitting `'close'` -
    // `process.stdout`, a pooled sink, a long-lived socket. Unbounded, it would stay for
    // the life of the process: swallowing the caller's own later errors, and pinning the
    // request scope it closes over to the stream's lifetime.
    const writable = new EventEmitter() as EventEmitter & WritableLike;
    writable.write = () => true;
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => {};

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const req = new MockClientRequest();
        const res = new MockIncomingMessage(200, {
          'content-type': 'application/octet-stream',
          'content-length': '3',
        });
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('abc'));
            res.emit('end');
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const adapter = new NodeAdapter();

      await adapter.send({
        requestURL: 'http://example.test/data',
        method: 'GET',
        headers: {},
        streamResponse: () => writable,
      });

      // This mock emits neither `'error'` nor `'close'`, so only the backstop can take the
      // absorber off.
      await new Promise((resolve) => setTimeout(resolve, 1_300));

      expect(writable.listenerCount('error')).toBe(0);
      expect(writable.listenerCount('close')).toBe(0);
    } finally {
      requestSpy.mockRestore();
    }
  }, 10_000);

  test('reused streamResponse writables do not retain listeners between requests', async () => {
    const writable = new EventEmitter() as EventEmitter & WritableLike;
    writable.write = () => true;
    writable.end = (callback?: () => void) => {
      callback?.();
    };
    writable.destroy = () => {};

    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        const req = new MockClientRequest();
        const res = new MockIncomingMessage(200, {
          'content-type': 'application/octet-stream',
          'content-length': '3',
        });
        const cb = callback as
          ((res: http.IncomingMessage) => void) | undefined;

        queueMicrotask(() => {
          cb?.(res as unknown as http.IncomingMessage);
          queueMicrotask(() => {
            res.emit('data', Buffer.from('abc'));
            res.emit('end');
          });
        });

        return req as unknown as http.ClientRequest;
      },
    );

    try {
      const adapter = new NodeAdapter();

      for (let i = 0; i < 3; i++) {
        const result = await adapter.send({
          requestURL: 'http://example.test/data',
          method: 'GET',
          headers: {},
          streamResponse: () => writable,
        });

        expect(result.isStreamed).toBe(true);
        expect(writable.listenerCount('drain')).toBe(0);

        // At most one `'error'` listener, and the same one every time - not zero.
        //
        // `cleanup` leaves the shared pending-error absorber attached on every settle
        // path, because it takes this request's own `onWritableError` off on all of them
        // and an `'error'` event with no listener ends the process. A real `fs.WriteStream`
        // closes its descriptor *after* `'finish'`, so a failing `fs.close(fd)` lands
        // exactly in that gap on the ordinary success path.
        //
        // What this test is named for is accumulation, and that is what is asserted: the
        // absorber is keyed on the writable through a `WeakMap`, so three requests over one
        // reused writable attach one listener between them rather than three. A real stream
        // emits `'close'` and it comes straight back off; this mock emits neither `'close'`
        // nor `'error'`, which is the one shape that holds it - inert, bounded, and never
        // more than one.
        expect(writable.listenerCount('error')).toBeLessThanOrEqual(1);

        // And the absorber is doing its job: an `'error'` with no listener at all is an
        // uncaught exception, which `EventEmitter` raises synchronously from `emit`.
        expect(() =>
          writable.emit('error', new Error('late close failed')),
        ).not.toThrow();
      }
    } finally {
      requestSpy.mockRestore();
    }
  });
});

describe('NodeAdapter via HTTPClient', () => {
  let server: TestServer;
  let client: HTTPClient;

  beforeAll(() => {
    server = startTestServer();
    client = makeClient({}, server.url);
  });

  afterAll(async () => {
    await server.stop();
  });

  // --- HTTP methods ---

  test('GET returns JSON response', async () => {
    const res = await client
      .get('/api/users/1')
      .send<{ id: string; name: string }>();

    expect(res.status).toBe(200);
    expect(res.isJSON).toBe(true);
    expect(res.body.id).toBe('1');
  });

  test('POST with JSON body is echoed back', async () => {
    const res = await client
      .post('/api/users')
      .json({ name: 'Alice' })
      .send<{ created: boolean; data: { name: string } }>();

    expect(res.status).toBe(201);
    expect(res.body.created).toBe(true);
    expect(res.body.data.name).toBe('Alice');
  });

  test('text response is parsed as text', async () => {
    const res = await client.get('/api/text').send<string>();
    expect(res.isText).toBe(true);
    expect(res.body).toBe('hello world');
  });

  test('malformed JSON is surfaced as text with isParseError', async () => {
    const res = await client.get('/api/invalid-json').send<string>();

    expect(res.status).toBe(200);
    expect(res.isJSON).toBe(false);
    expect(res.isText).toBe(false);
    expect(res.isParseError).toBe(true);
    expect(res.body).toBe('{"broken":');
  });

  test('PUT echoes body', async () => {
    const res = await client
      .put('/api/update')
      .json({ value: 42 })
      .send<{ updated: boolean; data: { value: number } }>();

    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(true);
    expect(res.body.data.value).toBe(42);
  });

  test('HEAD request returns headers without body', async () => {
    const res = await client.head('/api/head').send();
    expect(res.status).toBe(200);
    expect(res.headers['x-head-ok']).toBe('true');
    expect(res.body).toBeNull();
  });

  test('204 no-content response has null body', async () => {
    const res = await client.get('/api/no-content').send();
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
  });

  test('500 response returns status 500 with body', async () => {
    const res = await client.get('/api/error').send<{ error: string }>();
    expect(res.status).toBe(500);
    expect(res.isFailed).toBe(false);
    expect(res.body.error).toBe('internal server error');
  });

  test('response headers pass through', async () => {
    const res = await client.get('/api/set-cookie').send();
    // set-cookie is multi-value — check the header key exists
    expect(res.headers['set-cookie']).toBeDefined();
  });

  test('repeated request headers are accepted and materialized by Node', async () => {
    const res = await client
      .get('/api/test')
      .headers({
        accept: ['application/json', 'text/plain'],
      })
      .send<{ headers: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.body.headers.accept).toBe('application/json, text/plain');
  });

  test('credentials in the request URL fail the request; an Authorization header is sent', async () => {
    const port = new URL(server.url).port;
    const builder = client.get(
      `http://alice:secret@localhost:${port}/api/test`,
    );
    await builder.send();

    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.attemptCount).toBe(1);

    const res = await client
      .get(`http://localhost:${port}/api/test`)
      .headers({ authorization: 'Basic YWxpY2U6c2VjcmV0' })
      .send<{ headers: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.body.headers.authorization).toBe('Basic YWxpY2U6c2VjcmV0');
  });

  // --- FormData ---

  test('FormData with string fields is uploaded correctly', async () => {
    const fd = new FormData();
    fd.append('username', 'alice');
    fd.append('role', 'admin');

    const res = await client
      .post('/api/upload')
      .formData(fd)
      .send<{ received: boolean; fields: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
    expect(res.body.fields.username).toBe('alice');
    expect(res.body.fields.role).toBe('admin');
  });

  test('FormData file upload integrity: server hash matches client hash', async () => {
    // Build a 64 KB in-memory buffer with a recognizable pattern so random
    // chance can't mask a byte-mangling bug (truncation, encoding corruption).
    const bytes = new Uint8Array(64 * 1024);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = i % 256;
    }

    const clientHash = crypto
      .createHash('sha256')
      .update(Buffer.from(bytes.buffer))
      .digest('hex');

    const fd = new FormData();
    fd.append(
      'file',
      new File([bytes], 'integrity.bin', { type: 'application/octet-stream' }),
    );

    const res = await client
      .post('/api/upload-hash')
      .formData(fd)
      .send<{ hash: string }>();

    expect(res.status).toBe(200);
    expect(res.body.hash).toBe(clientHash);
  });

  test('raw Uint8Array upload integrity: server hash matches client hash', async () => {
    // Same pattern as the FormData integrity test but sends raw binary body
    // directly (content-type: application/octet-stream) to verify the bytes
    // arrive intact without FormData framing.
    const bytes = new Uint8Array(64 * 1024);

    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = i % 256;
    }

    const clientHash = crypto
      .createHash('sha256')
      .update(Buffer.from(bytes.buffer))
      .digest('hex');

    const res = await client
      .post('/api/raw-upload-hash')
      .headers({ 'content-type': 'application/octet-stream' })
      .body(bytes)
      .send<{ hash: string }>();

    expect(res.status).toBe(200);
    expect(res.body.hash).toBe(clientHash);
  });

  test('FormData with file is uploaded and echoed as file reference', async () => {
    const fd = new FormData();
    fd.append(
      'avatar',
      new File(['hello file'], 'avatar.png', { type: 'image/png' }),
    );

    const res = await client
      .post('/api/upload')
      .formData(fd)
      .send<{ received: boolean; fields: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.body.fields.avatar).toBe('[File: avatar.png]');
  });

  test('FormData with non-ASCII filename reaches the Bun parser intact', async () => {
    const fd = new FormData();
    fd.append(
      'cv',
      new File(['hello file'], 'résumé.pdf', { type: 'application/pdf' }),
    );

    const res = await client
      .post('/api/upload')
      .formData(fd)
      .send<{ received: boolean; fields: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.body.fields.cv).toBe('[File: résumé.pdf]');
  });

  // --- redirects ---

  test('followRedirects false settles with redirect_disabled on 301', async () => {
    const redirectClient = makeClient({}, server.url, {
      followRedirects: false,
    });

    const builder = redirectClient.get('/api/redirect/301');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(false);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(false);
    expect(res.detectedRedirectURL).toBe(`${server.url}/api/test`);
    expect(builder.error?.code).toBe('redirect_disabled');
    expect(builder.error?.wasRedirectDetected).toBe(true);
    expect(builder.error?.wasRedirectFollowed).toBe(false);
    expect(builder.error?.detectedRedirectURL).toBe(`${server.url}/api/test`);
  });

  test('followRedirects true follows 301 and sets wasRedirectFollowed', async () => {
    const redirectClient = makeClient({}, server.url, {
      followRedirects: true,
    });

    const res = await redirectClient
      .get('/api/redirect/301')
      .send<{ headers: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(true);
    expect(res.redirectHistory).toEqual([`${server.url}/api/test`]);
  });

  // --- upload progress ---

  test('upload progress fires on POST with large body', async () => {
    const events: number[] = [];
    // Body exceeds CHUNK_SIZE (16 KB) so at least two progress events fire,
    // confirming chunked write is working rather than one bulk upload event.
    const largeBody = 'x'.repeat(32 * 1024);

    await client
      .post('/api/users')
      .text(largeBody)
      .onUploadProgress((e) => {
        events.push(e.progress);
      })
      .send();

    expect(events.length).toBeGreaterThan(1);
    expect(events[events.length - 1]).toBe(1);
  });

  test('upload progress fires for FormData body', async () => {
    const events: number[] = [];
    const fd = new FormData();
    fd.append('field', 'value');

    await client
      .post('/api/upload')
      .formData(fd)
      .onUploadProgress((e) => {
        events.push(e.progress);
      })
      .send();

    expect(events.length).toBeGreaterThan(0);
    expect(events[events.length - 1]).toBe(1);
  });

  // --- download progress ---

  test('download progress fires on response with content-length', async () => {
    const events: Array<{ loaded: number; total: number; progress: number }> =
      [];

    await client
      .get('/api/binary')
      .onDownloadProgress((e) => {
        events.push(e);
      })
      .send();

    expect(events.length).toBeGreaterThan(0);
    expect(events[events.length - 1].progress).toBe(1);

    // Final loaded should equal the full 2048-byte payload
    expect(events[events.length - 1].loaded).toBe(2048);
  });

  test('buffered download reports progress: -1 when Content-Length is absent', async () => {
    const events: Array<{ loaded: number; total: number; progress: number }> =
      [];

    await client
      .get('/api/chunked')
      .onDownloadProgress((e) => events.push(e))
      .send();

    // At least one intermediate event should carry progress: -1 (no
    // Content-Length so total is unknown until the stream ends).
    expect(events.some((e) => e.progress === -1)).toBe(true);
    // total falls back to loaded when unknown — must be > 0.
    const unknownEvents = events.filter((e) => e.progress === -1);
    expect(unknownEvents.every((e) => e.total === e.loaded)).toBe(true);
    // Final event is always 1.
    expect(events[events.length - 1].progress).toBe(1);
  });

  // --- streaming ---

  test('streamResponse pipes body into writable and resolves with isStreamed: true', async () => {
    const { stream, getBytes } = makeMemoryWritable();

    const res = await client
      .get('/api/binary')
      .streamResponse((_info, _ctx) => stream)
      .send();

    expect(res.isStreamed).toBe(true);
    expect(res.isStreamError).toBe(false);
    expect(res.isCancelled).toBe(false);
    expect(res.body).toBeNull();
    // All 2048 bytes should have arrived in the writable
    expect(getBytes().length).toBe(2048);
    // Verify byte content is correct (0-255 repeating)
    const bytes = getBytes();
    for (let i = 0; i < 2048; i++) {
      expect(bytes[i]).toBe(i % 256);
    }
  });

  test('streamResponse fires download progress during streaming', async () => {
    const events: number[] = [];
    const { stream } = makeMemoryWritable();

    await client
      .get('/api/binary')
      .streamResponse((_info, _ctx) => stream)
      .onDownloadProgress((e) => {
        events.push(e.progress);
      })
      .send();

    expect(events.length).toBeGreaterThan(0);
    expect(events[events.length - 1]).toBe(1);
  });

  test('streaming download reports progress: -1 when Content-Length is absent', async () => {
    const events: Array<{ loaded: number; total: number; progress: number }> =
      [];
    const { stream } = makeMemoryWritable();

    await client
      .get('/api/chunked')
      .streamResponse((_info, _ctx) => stream)
      .onDownloadProgress((e) => events.push(e))
      .send();

    // At least one event should carry progress: -1 (no Content-Length).
    expect(events.some((e) => e.progress === -1)).toBe(true);
    // total falls back to loaded when unknown — must be > 0.
    const unknownEvents = events.filter((e) => e.progress === -1);
    expect(unknownEvents.every((e) => e.total === e.loaded)).toBe(true);
    // Final event is always 1.
    expect(events[events.length - 1].progress).toBe(1);
  });

  test('streamResponse returning null cancels the request (isCancelled: true)', async () => {
    // null from factory = user-initiated cancel (e.g. not enough disk space,
    // or decided post-headers that this response should not be written).
    const attemptEnds: Array<{ status: number; willRetry: boolean }> = [];

    const res = await client
      .get('/api/binary')
      .streamResponse(() => null)
      .onAttemptEnd((e) => {
        attemptEnds.push({ status: e.status, willRetry: e.willRetry });
      })
      .send();

    expect(res.isCancelled).toBe(true);
    expect(res.isFailed).toBe(true);
    // The status of the answer it declined, whose headers had arrived.
    expect(attemptEnds).toEqual([{ status: 200, willRetry: false }]);
  });

  test('streamResponse returning null produces no cancelReason on the error', async () => {
    const builder = client.get('/api/binary').streamResponse(() => null);
    const res = await builder.send();

    expect(res.isCancelled).toBe(true);
    expect(builder.error?.cancelReason).toBeUndefined();
  });

  test('streamResponse returning { cancel: true } cancels without a reason', async () => {
    const builder = client
      .get('/api/binary')
      .streamResponse(() => ({ cancel: true as const }));
    const res = await builder.send();

    expect(res.isCancelled).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.cancelReason).toBeUndefined();
  });

  test('streamResponse returning { cancel: true, reason } surfaces cancelReason on the error', async () => {
    const builder = client.get('/api/binary').streamResponse(() => ({
      cancel: true as const,
      reason: 'not enough disk space',
    }));
    const res = await builder.send();

    expect(res.isCancelled).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.cancelReason).toBe('not enough disk space');
  });

  test("a streamResponse decline's reason is not an enumerable member of its AbortError", async () => {
    let caught: unknown;
    try {
      await new NodeAdapter().send(
        makeAdapterRequest(`${server.url}/api/binary`, {
          streamResponse: () => ({
            cancel: true as const,
            reason: 'private reason',
          }),
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).name).toBe('AbortError');
    // Still carried for the client, which reads it as `cancelReason`.
    expect(
      (caught as Record<PropertyKey, unknown>)[STREAM_FACTORY_CANCEL_KEY],
    ).toBe('private reason');
    expect(Object.keys(caught as object)).not.toContain(
      STREAM_FACTORY_CANCEL_KEY,
    );
    expect(JSON.stringify(caught)).not.toContain('private reason');
  });

  test('streamResponse is called on a 2xx with its real status, a resumed download among them', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/created') {
        res.writeHead(201, { 'Content-Length': '4' });
      } else {
        expect(req.headers.range).toBe('bytes=4-');
        res.writeHead(206, {
          'Content-Length': '4',
          'Content-Range': 'bytes 4-7/8',
        });
      }
      res.end('body');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const rangeClient = new HTTPClient({
      adapter: new NodeAdapter(),
      baseURL: `http://127.0.0.1:${String(port)}`,
    });

    try {
      for (const [path, status, headers] of [
        ['/resume', 206, { range: 'bytes=4-' }],
        ['/created', 201, {}],
      ] as const) {
        const statuses: number[] = [];
        const chunks: Buffer[] = [];
        const res = await rangeClient
          .get(path)
          .headers(headers)
          .streamResponse((info) => {
            statuses.push(info.status);
            return new Writable({
              write(chunk: Buffer, _encoding, callback): void {
                chunks.push(chunk);
                callback();
              },
            });
          })
          .send();

        expect(statuses).toEqual([status]);
        expect(res.status).toBe(status);
        expect(res.isStreamed).toBe(true);
        expect(res.isFailed).toBe(false);
        expect(res.body).toBeNull();
        expect(Buffer.concat(chunks).toString()).toBe('body');
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('streamResponse is not called on error status codes', async () => {
    // The factory must not be invoked for a response that is no success — error bodies
    // should be buffered normally so callers can inspect them.
    let wasFactoryCalled = false;

    const res = await client
      .get('/api/error')
      .streamResponse(() => {
        wasFactoryCalled = true;
        return null;
      })
      .send<{ error: string }>();

    expect(wasFactoryCalled).toBe(false);
    expect(res.status).toBe(500);
    expect(res.isStreamed).toBe(false);
    expect(res.body.error).toBe('internal server error');
  });

  test('writable error during streaming resolves as a failed stream error', async () => {
    // Errors mid-stream (disk full, stream destroyed) should fail the request
    // while preserving the real HTTP status so callers do not treat a partial
    // streamed download as success.
    const errorWritable = makeErrorWritable(1); // error on first byte
    const progressEvents: number[] = [];
    const attemptEnds: Array<{ status: number; willRetry: boolean }> = [];
    const finalErrorCodes: string[] = [];

    client.addErrorObserver((error) => {
      finalErrorCodes.push(error.code);
    });

    const builder = client
      .get('/api/binary')
      .streamResponse(() => errorWritable)
      .onDownloadProgress((e) => {
        progressEvents.push(e.progress);
      })
      .onAttemptEnd((e) => {
        attemptEnds.push({ status: e.status, willRetry: e.willRetry });
      });

    const res = await builder.send();

    expect(res.isCancelled).toBe(false);
    expect(res.isStreamError).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('stream_write_error');
    expect(builder.error?.cause?.message).toBe(
      'Simulated write failure (disk full)',
    );
    expect(progressEvents).toEqual([]);

    // Real HTTP status preserved — server responded correctly, local write broke
    expect(res.status).toBe(200);
    expect(attemptEnds).toEqual([{ status: 200, willRetry: false }]);
    expect(finalErrorCodes).toEqual(['stream_write_error']);
  });

  test('streamResponse throws if used with a non-node adapter', async () => {
    // Client-level guard: streamResponse is NodeAdapter-only. Using it with
    // any other adapter (Mock, Fetch, XHR) throws before the request is sent.
    const { MockAdapter } = await import('./mock-adapter');
    const mockAdapter = new MockAdapter();
    mockAdapter.routes.get('/test', () => ({ status: 200 }));

    const mockClient = new HTTPClient({
      adapter: mockAdapter,
      baseURL: 'http://mock.test',
    });

    const finalErrorCodes: string[] = [];
    mockClient.addErrorObserver((error) => {
      finalErrorCodes.push(error.code);
    });

    const builder = mockClient.get('/test').streamResponse(() => null);
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('request_setup_error');
    expect(builder.error?.cause?.message).toMatch(/streamResponse.*node/i);
    expect(finalErrorCodes).toEqual(['request_setup_error']);
  });

  // --- cancellation ---

  test('cancelled request resolves with isCancelled: true', async () => {
    const controller = new AbortController();
    const promise = client.get('/api/slow').signal(controller.signal).send();

    setTimeout(() => {
      controller.abort();
    }, 30);

    const res = await promise;
    expect(res.isCancelled).toBe(true);
    expect(res.isFailed).toBe(true);
  });

  test('builder.cancel(reason) surfaces cancelReason via NodeAdapter', async () => {
    const builder = client.get('/api/slow');
    const promise = builder.send();
    setTimeout(() => builder.cancel('user_navigated_away'), 30);
    const res = await promise;
    expect(res.isCancelled).toBe(true);
    expect(builder.error?.cancelReason).toBe('user_navigated_away');
  });

  test('builder.cancel() without reason produces no cancelReason via NodeAdapter', async () => {
    const builder = client.get('/api/slow');
    const promise = builder.send();
    setTimeout(() => builder.cancel(), 30);
    await promise;
    expect(builder.error?.cancelReason).toBeUndefined();
  });

  // --- transport errors ---

  test('connection refused resolves with status 0', async () => {
    // Port 1 is effectively always refused — OS-level TCP rejection, not HTTP.
    // The adapter catches ECONNREFUSED and resolves with status 0 so retry
    // logic and observers get a consistent response object (no thrown errors).
    const errorClient = makeClient({}, 'http://localhost:1');

    const builder = errorClient.get('/test').timeout(2000);
    const res = await builder.send();
    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(true);
    expect(res.isFailed).toBe(true);
    // Every surface is checked rather than one, because runtimes disagree about where
    // the refusal is recorded. A single-stack connect gives an `Error` whose message
    // reads `connect ECONNREFUSED 127.0.0.1:1`. `localhost` is dual-stack, so both
    // `::1` and `127.0.0.1` are tried and the results are bundled into an
    // `AggregateError` whose own message is empty by spec, with `code` set and the
    // per-attempt errors in `errors`. Bun reported the flat form before 1.4.0 and the
    // aggregate one after, and either is correct - the test should not care which.
    interface ConnectFailure {
      code?: string;
      message?: string;
      errors?: ConnectFailure[];
    }

    const cause: ConnectFailure | undefined = builder.error?.cause;

    const surfaces = [
      cause?.code,
      cause?.message,
      ...(cause?.errors ?? []).flatMap((attempt) => [
        attempt.code,
        attempt.message,
      ]),
    ].filter((value): value is string => typeof value === 'string');

    expect(surfaces.some((value) => /ECONNREFUSED/i.test(value))).toBe(true);
  });

  test('a GET is still retried after a connection reset', async () => {
    const net = await import('node:net');

    let connections = 0;
    const server = net.createServer((socket) => {
      connections++;

      if (connections === 1) {
        socket.on('data', () => socket.destroy());
        return;
      }

      socket.on('data', () => {
        socket.end(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{"ok":true}',
        );
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${port}`,
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
      });

      const res = await client.get('/thing').send();

      // A reset mid-flight says nothing about replay safety for an idempotent
      // method — repeating a GET is always safe, so the retry must survive.
      expect(connections).toBe(2);
      expect(res.status).toBe(200);
    } finally {
      server.close();
    }
  });

  test('an early response with the body still uploading reports the answer and lets the upload finish', async () => {
    const net = await import('node:net');

    // A complete answer mid-upload, with the connection kept alive: a proxy replying
    // `413` before the body is finished is the ordinary shape of this. The write then
    // fails or parks, and the response path deliberately answers over it - but
    // `req.end()` only ever runs on the write path's success, so left at that, nothing
    // would finish the request and the socket would be held, unfinished and unusable,
    // until the server's own timeout.
    let didCloseSocket = false;
    let receivedBytes = 0;

    const server = net.createServer((socket) => {
      socket.on('close', () => {
        didCloseSocket = true;
      });

      socket.on('data', (chunk: Buffer) => {
        receivedBytes += chunk.length;
      });

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 413 Payload Too Large\r\nConnection: keep-alive\r\nContent-Length: 3\r\n\r\nno!',
        );
      });
    });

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
        // Large enough that the upload is still running when the answer lands.
        body: 'x'.repeat(bodySize),
      });

      // The server's real answer, not a fabricated transport error over it.
      expect(res.status).toBe(413);

      // This server keeps reading, so the upload finishes, all of it reaching the server
      // over a connection left up; that a stalled one is torn down instead is the next
      // test's, which stops reading and so can tell.
      expect(await res.requestBodySettled).toBeUndefined();

      const deadline = Date.now() + 10_000;
      while (receivedBytes < bodySize && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(receivedBytes).toBeGreaterThanOrEqual(bodySize);
      expect(didCloseSocket).toBe(false);
    } finally {
      server.close();
    }
  }, 20000);

  test('an early response with a stalled upload tears the request down', async () => {
    const net = await import('node:net');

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
      server.close();
    }
  }, 40000);

  test('an early response does not truncate an upload the server is still reading', async () => {
    const net = await import('node:net');

    // The other half of the early-response case, and the one the stall watchdog must not
    // break: with request buffering disabled the answer can arrive while the upload is
    // still going and the server goes on consuming it. Progress is reported only once per
    // accepted chunk, so a receiver that is merely busy for a moment reports nothing at
    // all - and a watchdog impatient with that cuts a body short of the `Content-Length`
    // already on the wire while handing the caller the early status as a clean success.
    let receivedBytes = 0;

    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // Only the assertion below decides the outcome.
      });

      socket.on('data', (chunk: Buffer) => {
        receivedBytes += chunk.length;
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

      await new Promise((resolve) => setTimeout(resolve, 4_000));

      // Every byte the caller handed over, not the prefix that fitted before the pause.
      expect(receivedBytes).toBeGreaterThanOrEqual(bodySize);
    } finally {
      server.close();
    }
  }, 20000);

  test('an upload cut short after the response settles `requestBodySettled`', async () => {
    const net = await import('node:net');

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
      server.close();
    }
  }, 30000);

  test('a cancel mid-upload carries the upload outcome on the throw', async () => {
    const net = await import('node:net');

    // The other half of the same contract. Every path that *resolves* carries
    // `requestBodySettled` on the response; a path that *throws* has no response to carry
    // it, and the promise lives in this adapter's closure - so it is tagged onto the error
    // instead. Without it `HTTPClient` built its cancelled response without the field, and
    // `await undefined` reported a clean upload for a body torn down mid-flight.
    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // The teardown reaches this side as a reset; nothing here asserts on it.
      });

      // Never read: the upload parks with the request still open.
      socket.pause();
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };
    const controller = new AbortController();

    try {
      const pending = new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        // Past what the socket buffers absorb, so the write is genuinely still running.
        body: 'x'.repeat(8 * 1024 * 1024),
        signal: controller.signal,
      });

      // Long enough for the writer to start and park.
      await new Promise((done) => setTimeout(done, 50));
      controller.abort();

      const thrown: unknown = await pending.then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).name).toBe('AbortError');

      const settled = (thrown as Record<PropertyKey, unknown>)[
        REQUEST_BODY_SETTLED_KEY
      ];

      expect(settled).toBeInstanceOf(Promise);

      // Resolves rather than rejecting, exactly as it does on the paths that resolve, so
      // an error nobody inspects cannot become an unhandled rejection.
      const failure = await (settled as Promise<Error | undefined>);

      expect(failure).toBeInstanceOf(Error);
    } finally {
      server.close();
    }
  }, 20000);

  test('a bodied request aborted before any write still carries the upload outcome', async () => {
    // Guards the window before the first write. Were the outcome promise created by the
    // first write - and the write branches are the last thing the adapter does - a signal
    // that was already aborted would throw from above them with nothing to tag, the field
    // would be omitted, and `await` would answer `undefined`: the documented value for a
    // body that went out in full, for one that never started. It is opened with the
    // request.
    const controller = new AbortController();

    controller.abort();

    // Never connected to: the abort is answered before the socket matters.
    const pending = new NodeAdapter().send({
      requestURL: 'http://127.0.0.1:1/upload',
      method: 'POST',
      headers: {},
      body: 'hello',
      signal: controller.signal,
    });

    const thrown: unknown = await pending.then(
      () => undefined,
      (error: unknown) => error,
    );

    expect((thrown as Error).name).toBe('AbortError');

    const settled = (thrown as Record<PropertyKey, unknown>)[
      REQUEST_BODY_SETTLED_KEY
    ];

    expect(settled).toBeInstanceOf(Promise);

    // The throw itself, not `undefined`. Nothing went out, and the promise settles rather
    // than hanging on a writer that is never going to run.
    expect(await (settled as Promise<Error | undefined>)).toBeInstanceOf(Error);

    // Not enumerable: a runtime printing this error prints its own enumerable properties,
    // and so do `describeError` and `serializeError`.
    expect(Object.keys(thrown as object)).not.toContain(
      REQUEST_BODY_SETTLED_KEY,
    );
  });

  test('a bodiless request aborted before any write carries no upload outcome', async () => {
    // Absence still means something: there is no upload to report on, so nothing is
    // claimed either way.
    const controller = new AbortController();

    controller.abort();

    const thrown: unknown = await new NodeAdapter()
      .send({
        requestURL: 'http://127.0.0.1:1/nothing',
        method: 'GET',
        headers: {},
        signal: controller.signal,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect((thrown as Error).name).toBe('AbortError');
    expect(
      (thrown as Record<PropertyKey, unknown>)[REQUEST_BODY_SETTLED_KEY],
    ).toBeUndefined();
  });

  test('a body that goes out in full settles `requestBodySettled` with no error', async () => {
    const net = await import('node:net');

    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // Only the assertions below decide the outcome.
      });

      socket.resume();

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nok',
        );
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        body: 'x'.repeat(64 * 1024),
      });

      expect(res.status).toBe(200);
      expect(await res.requestBodySettled).toBeUndefined();
    } finally {
      server.close();
    }
  }, 20000);

  test('a response that fails mid-stream still carries `requestBodySettled`', async () => {
    const net = await import('node:net');

    // The shape the field exists for, and the one it is easiest to miss: an early-ack
    // `200` whose *response* body then fails while the upload is still parked behind it.
    // The response resolves through `isStreamError`, and attaching the promise only to
    // the two success paths would mean `await response.requestBodySettled` gives
    // `undefined` here - which is exactly what a clean upload looks like, for a body that
    // never went out.
    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // The teardown below reaches this side as a reset; nothing here asserts on it.
      });

      socket.once('data', () => {
        // A length the body never reaches, so cutting the connection is a premature close
        // rather than a complete response.
        socket.write(
          'HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 1000\r\n\r\nok',
        );

        // Read nothing further: the upload parks behind the answer.
        socket.pause();

        setTimeout(() => {
          socket.destroy();
        }, 100);
      });
    });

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

      // The server's real status survives the stream failure, as it always has.
      expect(res.status).toBe(200);
      expect(res.isStreamError).toBe(true);

      // And the upload outcome travels with it.
      expect(res.requestBodySettled).toBeDefined();
      expect(await res.requestBodySettled).toBeInstanceOf(Error);
    } finally {
      server.close();
    }
  }, 20000);

  test('a transport failure before any headers still carries `requestBodySettled`', async () => {
    const net = await import('node:net');

    // The other half of the same gap: no response at all, the connection reset under an
    // upload that was still running. The adapter answers `{ status: 0, isTransportError }`,
    // and that response is bodied too - so it says what became of the body rather than
    // leaving the caller to read `undefined` as success.
    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // A reset on this side is the point of the test.
      });

      socket.once('data', () => {
        socket.destroy();
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        body: 'x'.repeat(8 * 1024 * 1024),
      });

      expect(res.status).toBe(0);
      expect(res.isTransportError).toBe(true);
      expect(res.requestBodySettled).toBeDefined();
      expect(await res.requestBodySettled).toBeInstanceOf(Error);
    } finally {
      server.close();
    }
  }, 20000);

  test('a 413 that stops reading keeps its status and its body', async () => {
    const net = await import('node:net');

    // What carrying the body failure on the response itself would have broken: the client
    // reads any `isTransportError` as a network failure and drops the body with it, so the
    // server's own explanation of the `413` would never reach the caller. The upload here
    // is torn down by the stall watchdog exactly as above; none of that may touch this
    // response.
    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // The client's teardown reaches this side as a reset.
      });

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 413 Payload Too Large\r\nConnection: keep-alive\r\nContent-Length: 15\r\n\r\n{"error":"big"}',
        );

        socket.pause();
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        body: 'x'.repeat(8 * 1024 * 1024),
      });

      expect(res.status).toBe(413);
      expect(res.isTransportError).toBeUndefined();
      expect(res.isStreamError).toBeUndefined();
      expect(res.errorCause).toBeUndefined();
      expect(new TextDecoder().decode(res.body ?? new Uint8Array())).toBe(
        '{"error":"big"}',
      );
    } finally {
      server.close();
    }
  }, 20000);

  test('an upload reset before the response body is in keeps the real status', async () => {
    const net = await import('node:net');

    // The write-path `catch` handlers stand down on `didReceiveResponse` and leave the
    // real status to the response path; `req.on('error')` must as well, since an
    // upload-side `ECONNRESET` fires both. `resolve` is first-call-wins, so otherwise,
    // whenever that error lands before the response body is fully in, the server's answer
    // would be replaced by a fabricated `{ status: 0, isTransportError: true }` - the
    // same overlay the early-response handling exists to prevent, reached from the other
    // entry point. The response here is deliberately left short of its `Content-Length`
    // so the reset wins the race every run.
    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // The reset below reaches this side too.
      });

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 413 Payload Too Large\r\nConnection: keep-alive\r\nContent-Length: 15\r\n\r\n{"err',
        );

        setTimeout(() => {
          socket.destroy();
        }, 50);
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        // Large enough that the upload is still running when the reset arrives.
        body: 'x'.repeat(32 * 1024 * 1024),
      });

      // The server's answer, and a truncated response reported as exactly that - not as a
      // connection that never produced one.
      expect(res.status).toBe(413);
      expect(res.isTransportError).toBeUndefined();
      expect(res.isStreamError).toBe(true);
    } finally {
      server.close();
    }
  }, 20000);

  test('an abort while the upload is still running keeps a response already received', async () => {
    const net = await import('node:net');

    // The other thing that waiting for the writer would break. The answer is complete at once
    // and the upload runs on behind it, so a signal that fires in that window must not
    // turn a response the caller already has into an `AbortError`.
    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // Only the assertions below decide the outcome.
      });

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nok',
        );

        socket.pause();
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };
    const controller = new AbortController();

    setTimeout(() => {
      controller.abort();
    }, 200);

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        body: 'x'.repeat(8 * 1024 * 1024),
        signal: controller.signal,
      });

      expect(res.status).toBe(200);
      expect(new TextDecoder().decode(res.body ?? new Uint8Array())).toBe('ok');
    } finally {
      server.close();
    }
  }, 20000);

  test('an empty-body POST whose headers reached the server is not replayable', async () => {
    const net = await import('node:net');

    // A raw TCP server so the connection can be killed the moment the request
    // arrives — Bun.serve gives no handle on the socket.
    const server = net.createServer((socket) => {
      socket.on('data', () => {
        // The request line and headers have landed; the server has it. Die
        // before answering.
        socket.destroy();
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/thing`,
        method: 'POST',
        headers: {},
        body: null,
      });

      expect(res.status).toBe(0);
      expect(res.isTransportError).toBe(true);

      // Zero body bytes were written — there was no body — yet the headers
      // reached the server, so the request may already have been acted on.
      // A body-byte counter would have called this safe to replay. Absent
      // rather than `false`: nothing here proves delivery either way.
      expect(res.wasDefinitelyNotSent).toBeUndefined();
      expect('wasDefinitelyNotSent' in res).toBe(false);

      // And nothing claims the stronger "unsafe for every method" verdict: a
      // reset says nothing about replaying an idempotent request.
      expect(res.isRetryable).toBeUndefined();
    } finally {
      server.close();
    }
  });

  test('a refused connection is still replayable', async () => {
    // Port 1 is refused at the TCP level, so nothing was ever written.
    const res = await new NodeAdapter().send({
      requestURL: 'http://localhost:1/thing',
      method: 'POST',
      headers: {},
      body: 'payload',
    });

    expect(res.status).toBe(0);
    expect(res.isTransportError).toBe(true);
    expect(res.wasDefinitelyNotSent).toBe(true);
  });

  test('a socketPath with no socket file there is still replayable', async () => {
    // `connect ENOENT`: nothing was ever written.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-adapter-sock-'));

    try {
      const res = await new NodeAdapter({
        socketPath: path.join(dir, 'missing.sock'),
      }).send({
        requestURL: 'http://localhost/thing',
        method: 'POST',
        headers: {},
        body: 'payload',
      });

      expect(res.status).toBe(0);
      expect(res.isTransportError).toBe(true);
      expect(res.errorCause).toMatchObject({ code: 'ENOENT' });
      expect(res.wasDefinitelyNotSent).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a file system code proves nothing was sent only from the connect of a socketPath request', async () => {
    // `EACCES` is a socket file this process may not open, as Node and Bun report it on
    // `connect`. The same code from any other step, or on a request dialed over TCP, is
    // not read as proof.
    const outcomes: Array<boolean | undefined> = [];
    for (const [socketPath, error] of [
      ['/tmp/test.sock', { code: 'EACCES', syscall: 'connect' }],
      ['/tmp/test.sock', { code: 'ENOENT', syscall: 'connect' }],
      ['/tmp/test.sock', { code: 'EACCES', syscall: 'write' }],
      [undefined, { code: 'ENOENT', syscall: 'connect' }],
    ] as const) {
      const req = new MockClientRequest();
      const requestSpy = spyOn(http, 'request').mockImplementation(() => {
        queueMicrotask(() => {
          req.emit('error', Object.assign(new Error('failed'), error));
        });
        return req as unknown as http.ClientRequest;
      });

      try {
        const res = await new NodeAdapter(
          socketPath === undefined ? {} : { socketPath },
        ).send({
          requestURL: 'http://localhost/thing',
          method: 'POST',
          headers: {},
          body: 'payload',
        });

        expect(res.isTransportError).toBe(true);
        outcomes.push(res.wasDefinitelyNotSent);
      } finally {
        requestSpy.mockRestore();
      }
    }

    expect(outcomes).toEqual([true, true, undefined, undefined]);
  });

  test('a socketPath that is a regular file proves nothing was sent', async () => {
    // `ENOTSOCK` for the file and `ENOTDIR` or `ECONNREFUSED` under it, by runtime: each
    // is the socket's `connect`.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-adapter-sock-'));
    const file = path.join(dir, 'regular');
    fs.writeFileSync(file, '');

    try {
      for (const socketPath of [file, path.join(file, 'under')]) {
        const res = await new NodeAdapter({ socketPath }).send({
          requestURL: 'http://localhost/thing',
          method: 'POST',
          headers: {},
          body: 'payload',
        });

        expect(res.isTransportError).toBe(true);
        expect(res.wasDefinitelyNotSent).toBe(true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(['ENOTSOCK', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP', 'EINVAL'])(
    'a socketPath connect %s proves nothing was sent',
    async (code) => {
      const req = new MockClientRequest();
      const requestSpy = spyOn(http, 'request').mockImplementation(() => {
        queueMicrotask(() => {
          req.emit(
            'error',
            Object.assign(new Error('failed'), { code, syscall: 'connect' }),
          );
        });
        return req as unknown as http.ClientRequest;
      });

      try {
        const res = await new NodeAdapter({
          socketPath: '/tmp/test.sock',
        }).send({
          requestURL: 'http://localhost/thing',
          method: 'POST',
          headers: {},
          body: 'payload',
        });

        expect(res.wasDefinitelyNotSent).toBe(true);
      } finally {
        requestSpy.mockRestore();
      }
    },
  );

  // --- query params ---

  test('query params are serialized and echoed back', async () => {
    const res = await client
      .get('/api/query')
      .params({ q: 'hello', page: '2' })
      .send<{ params: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.body.params).toMatchObject({ q: 'hello', page: '2' });
  });
});

// ---------------------------------------------------------------------------
// Low-level adapter.send() tests — contract details the client layer would
// obscure (StreamResponseInfo shape, abort timing, status pass-through, etc.)
// ---------------------------------------------------------------------------

describe('NodeAdapter via HTTPClient — early 307 with a cookie jar', () => {
  test('waits for the upload to settle, then carries the hop-1 cookie onto hop 2', async () => {
    // The combination the pieces were each tested for: a real server answers a large
    // `POST` with `307` before reading the body, the client waits on the hop's
    // `requestBodySettled` before dispatching hop 2, and the `Set-Cookie` from hop 1
    // rides onto hop 2 through the jar. Ordering is asserted on the client: hop 1's
    // outcome settles before attempt 2 starts, observed without holding the client -
    // the observer registers a `.then`, it does not `await`, since an awaited observer
    // would hold hop 2 itself and pass with the client's wait deleted. The server's
    // clock is not compared: the writer finishes when the last bytes reach the kernel,
    // and the in-process server reads them a few milliseconds after that, so "hop 2
    // started after the server had the body" is not a promise the client makes.
    //
    // A raw socket rather than `node:http`: the server must answer while the request
    // body is still arriving, and still count every byte of it afterwards, which an
    // `IncomingMessage` that has already been answered does not promise on every runtime.
    const net = await import('node:net');
    const bodySize = 8 * 1024 * 1024;
    let uploadBytes = 0;
    let uploadEndedAt: number | undefined;
    let secondCookieHeader: string | undefined;
    const openSockets = new Set<Socket>();

    const server = net.createServer((socket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));

      let buffered = Buffer.alloc(0);
      let headerLength = -1;
      let contentLength = 0;
      let bodyBytes = 0;
      let isUpload = false;

      socket.on('data', (chunk: Buffer) => {
        if (headerLength === -1) {
          buffered = Buffer.concat([buffered, chunk]);
          const headerEnd = buffered.indexOf('\r\n\r\n');

          if (headerEnd === -1) {
            return;
          }

          headerLength = headerEnd + 4;
          const head = buffered.subarray(0, headerEnd).toString('latin1');
          const [requestLine = '', ...headerLines] = head.split('\r\n');
          const headers = new Map(
            headerLines.map((line) => {
              const separator = line.indexOf(':');

              return [
                line.slice(0, separator).trim().toLowerCase(),
                line.slice(separator + 1).trim(),
              ];
            }),
          );

          isUpload = requestLine.startsWith('POST /upload ');
          contentLength = Number(headers.get('content-length') ?? '0');

          // Both hops are answered at the headers, both keep-alive, and neither socket
          // is ended from here. A `307` resends the `POST`, so hop 2 is an upload too,
          // and it is hop 2's outcome the final response reports. On `Connection:
          // close` Node's client finalizes the socket's writable side as soon as the
          // response is consumed, and the writer reports the body cut short; ending
          // the socket the instant the last byte lands races the writer's own finish
          // the same way. The client closes them once its writer is finished.
          if (isUpload) {
            socket.write(
              'HTTP/1.1 307 Temporary Redirect\r\nLocation: /second\r\nSet-Cookie: hop=1; Path=/\r\nConnection: keep-alive\r\nContent-Length: 0\r\n\r\n',
            );
          } else {
            secondCookieHeader = headers.get('cookie');
            socket.write(
              'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nok',
            );
          }

          chunk = buffered.subarray(headerLength);
        }

        bodyBytes += chunk.length;

        if (isUpload) {
          uploadBytes = bodyBytes;

          if (bodyBytes >= contentLength) {
            uploadEndedAt = Date.now();
          }
        }
      });

      socket.on('error', () => {
        // The client may tear the socket down after the response; not this test's concern.
      });
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };
    const jar = new CookieJar();
    const client = makeClient({}, `http://127.0.0.1:${port}`, {
      cookieJar: jar,
      followRedirects: true,
    });
    const order: string[] = [];

    client.addResponseObserver(
      (res) => {
        if (res.status === 307 && res.requestBodySettled !== undefined) {
          order.push('hop-1-seen');
          void res.requestBodySettled.then(() => {
            order.push('hop-1-settled');
          });
        }
      },
      { phases: ['redirect'] },
    );

    try {
      const res = await client
        .post('/upload')
        .onAttemptStart((event) => {
          if (event.attemptNumber === 2) {
            order.push('attempt-2-start');
          }
        })
        .body('x'.repeat(bodySize))
        .send();

      expect(res.status).toBe(200);
      expect(res.wasRedirectFollowed).toBe(true);
      expect(await res.requestBodySettled).toBeUndefined();

      expect(secondCookieHeader).toBe('hop=1');
      expect(jar.getCookieFor('hop', `http://127.0.0.1:${port}/`)?.value).toBe(
        '1',
      );

      expect(order).toEqual(['hop-1-seen', 'hop-1-settled', 'attempt-2-start']);

      // And the server did receive the whole body: the settle was a real finish, not a
      // teardown.
      expect(uploadBytes).toBe(bodySize);
      expect(uploadEndedAt).toBeDefined();
    } finally {
      for (const socket of openSockets) {
        socket.destroy();
      }

      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }, 20000);
});

describe('NodeAdapter.send() — low-level contract', () => {
  let server: TestServer;
  let adapter: NodeAdapter;

  beforeAll(() => {
    server = startTestServer();
    adapter = new NodeAdapter();
  });

  afterAll(async () => {
    await server.stop();
  });

  test('getType returns node', () => {
    expect(adapter.getType()).toBe('node');
  });

  test('status codes pass through correctly', async () => {
    const res404 = await adapter.send(
      makeAdapterRequest(`${server.url}/api/does-not-exist`),
    );
    expect(res404.status).toBe(404);

    const res500 = await adapter.send(
      makeAdapterRequest(`${server.url}/api/error`),
    );
    expect(res500.status).toBe(500);
  });

  test('pre-aborted signal throws AbortError', async () => {
    const controller = new AbortController();
    controller.abort();

    let caught: Error | undefined;

    try {
      await adapter.send(
        makeAdapterRequest(`${server.url}/api/test`, {
          signal: controller.signal,
        }),
      );
    } catch (error) {
      caught = error as Error;
    }

    expect(caught?.name).toBe('AbortError');
  });

  test('a signal aborted while the request is made is answered as the abort', async () => {
    // Its event fires before the adapter's listener is on it.
    const controller = new AbortController();
    const req = new MockClientRequest();
    const requestSpy = spyOn(http, 'request').mockImplementation(() => {
      controller.abort();
      return req as unknown as http.ClientRequest;
    });

    try {
      const outcome = await Promise.race([
        adapter
          .send({
            requestURL: `${server.url}/api/test`,
            method: 'GET',
            headers: {},
            signal: controller.signal,
          })
          .then(
            () => 'answered',
            (error: unknown) => error as Error,
          ),
        new Promise<'hung'>((resolve) =>
          setTimeout(() => resolve('hung'), 2_000),
        ),
      ]);

      expect((outcome as Error).name).toBe('AbortError');
      expect(req.destroyed).toBe(true);
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('a pre-aborted signal opens no connection', async () => {
    // Refused before the request is made: one made and destroyed at once still connects.
    const controller = new AbortController();
    controller.abort();
    const requestSpy = spyOn(http, 'request');

    try {
      for (const body of [undefined, 'payload']) {
        const outcome = await adapter
          .send({
            requestURL: `${server.url}/api/test`,
            method: 'POST',
            headers: {},
            body,
            signal: controller.signal,
          })
          .then(
            () => undefined,
            (error: unknown) => error as Error,
          );

        expect(outcome?.name).toBe('AbortError');
      }

      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
    }
  });

  test('upload progress fires to 100% for no-body request', async () => {
    const events: number[] = [];

    await adapter.send(
      makeAdapterRequest(`${server.url}/api/test`, {
        onUploadProgress: (e) => {
          events.push(e.progress);
        },
      }),
    );

    // No-body requests fire 0% before send and 100% after response headers
    expect(events).toContain(1);
  });

  test('download progress fires with final loaded === content-length', async () => {
    const events: Array<{ loaded: number; total: number; progress: number }> =
      [];

    await adapter.send(
      makeAdapterRequest(`${server.url}/api/binary`, {
        onDownloadProgress: (e) => {
          events.push(e);
        },
      }),
    );

    expect(events.length).toBeGreaterThan(0);
    expect(events[events.length - 1].progress).toBe(1);
    expect(events[events.length - 1].loaded).toBe(2048);
    expect(events[events.length - 1].total).toBe(2048);
  });

  test('streamResponse factory receives correct StreamResponseInfo fields', async () => {
    let capturedInfo: StreamResponseInfo | undefined;
    const { stream } = makeMemoryWritable();

    await adapter.send(
      makeAdapterRequest(`${server.url}/api/set-cookies`, {
        streamResponse: (info, _ctx) => {
          capturedInfo = info;
          return stream;
        },
        attemptNumber: 2,
        requestID: 'test-req-abc',
      }),
    );

    expect(capturedInfo?.status).toBe(200);
    expect(capturedInfo?.attempt).toBe(2);
    expect(capturedInfo?.requestID).toBe('test-req-abc');
    expect(capturedInfo?.url).toContain('/api/set-cookies');
    expect(typeof capturedInfo?.headers['content-type']).toBe('string');
    expect(Array.isArray(capturedInfo?.headers['set-cookie'])).toBe(true);
  });

  test('streamResponse factory throwing rejects the promise', async () => {
    // Factory errors are non-retryable setup failures — treated like interceptor
    // errors. The adapter rejects rather than resolving with an error status so
    // the client can distinguish this from a server-side failure.
    let caught: Error | undefined;

    try {
      await adapter.send(
        makeAdapterRequest(`${server.url}/api/binary`, {
          streamResponse: () => {
            throw new Error('factory failed: no space left on device');
          },
        }),
      );
    } catch (error) {
      caught = error as Error;
    }

    expect(caught?.message).toBe('factory failed: no space left on device');
  });

  test('streamResponse returning null rejects with AbortError', async () => {
    // null = factory-initiated cancel. The adapter fires the stream's abort
    // signal (so cleanup listeners run) then rejects as AbortError, which the
    // client catches and turns into isCancelled: true.
    let caught: Error | undefined;

    try {
      await adapter.send(
        makeAdapterRequest(`${server.url}/api/binary`, {
          streamResponse: () => null,
        }),
      );
    } catch (error) {
      caught = error as Error;
    }

    expect(caught?.name).toBe('AbortError');
  });

  test('streamResponse context signal fires when factory returns null', async () => {
    // The attempt-scoped AbortSignal passed to the factory fires in all
    // terminal cases so cleanup code co-located with stream setup always runs.
    // When the factory returns null (cancel), streamAbort.abort() is called
    // immediately — this is the most direct way to verify the signal propagates.
    let wasStreamSignalFired = false;

    const promise = adapter.send(
      makeAdapterRequest(`${server.url}/api/binary`, {
        streamResponse: (_info, ctx) => {
          ctx.signal.addEventListener('abort', () => {
            wasStreamSignalFired = true;
          });
          // null = cancel; adapter calls streamAbort.abort() before rejecting
          return null;
        },
      }),
    );

    await promise.catch(() => {
      // swallow AbortError from null cancel
    });

    expect(wasStreamSignalFired).toBe(true);
  });

  test('response body is correct Uint8Array bytes', async () => {
    const res = await adapter.send(
      makeAdapterRequest(`${server.url}/api/binary`),
    );

    expect(res.body).toBeInstanceOf(Uint8Array);
    expect((res.body as Uint8Array).length).toBe(2048);

    // Spot-check byte content (0-255 repeating)
    for (let i = 0; i < 256; i++) {
      expect((res.body as Uint8Array)[i]).toBe(i % 256);
    }
  });
});

describe('NodeAdapter — custom CA (ca option)', () => {
  let tlsServer: TlsTestServer;

  beforeAll(async () => {
    tlsServer = await startTlsTestServer();
  });

  afterAll(async () => {
    await tlsServer.stop();
  });

  test('succeeds when ca matches server certificate chain', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter({ ca: getTestCACert() }),
      baseURL: tlsServer.url,
    });

    const res = await client.get('/api/test').send<{ ok: boolean }>();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('fails with network_error when no ca is provided (untrusted cert)', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter(),
      baseURL: tlsServer.url,
    });

    const res = await client.get('/api/test').send();

    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(true);
  });

  test('succeeds with rejectUnauthorized:false even without ca', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter({ rejectUnauthorized: false }),
      baseURL: tlsServer.url,
    });

    const res = await client.get('/api/test').send<{ ok: boolean }>();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('rejectUnauthorized:true verifies when NODE_TLS_REJECT_UNAUTHORIZED=0; unset follows the environment', async () => {
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

    try {
      const strict = await new HTTPClient({
        adapter: new NodeAdapter({ rejectUnauthorized: true }),
        baseURL: tlsServer.url,
      })
        .get('/api/test')
        .send();

      expect(strict.isFailed).toBe(true);
      expect(strict.isNetworkError).toBe(true);

      const unset = await new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: tlsServer.url,
      })
        .get('/api/test')
        .send();

      expect(unset.status).toBe(200);
    } finally {
      if (previous === undefined) {
        delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      } else {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
      }
    }
  });

  test('ca as Buffer is accepted', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter({ ca: Buffer.from(getTestCACert()) }),
      baseURL: tlsServer.url,
    });

    const res = await client.get('/api/test').send<{ ok: boolean }>();

    expect(res.status).toBe(200);
  });

  test('ca as array is accepted', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter({ ca: [getTestCACert()] }),
      baseURL: tlsServer.url,
    });

    const res = await client.get('/api/test').send<{ ok: boolean }>();

    expect(res.status).toBe(200);
  });
});

describe('NodeAdapter — servername option', () => {
  // Uses a cert with only DNS:localhost SAN — no IP SAN. Dialing 127.0.0.1
  // without servername fails because the IP doesn't match the DNS SAN.
  let tlsServer: TlsTestServer;

  beforeAll(async () => {
    tlsServer = await startTlsTestServerDnsOnly();
  });

  afterAll(async () => {
    await tlsServer.stop();
  });

  test('fails when dialing by IP without servername (IP not in cert SAN)', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter({ ca: getTestCACert() }),
      baseURL: tlsServer.url,
    });

    const res = await client.get('/api/test').send();

    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(true);
  });

  test('succeeds when servername matches the cert DNS SAN', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter({
        ca: getTestCACert(),
        servername: 'localhost',
      }),
      baseURL: tlsServer.url,
    });

    const res = await client.get('/api/test').send<{ ok: boolean }>();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});

// Asked once, of this runtime, using the same fixtures the tests use. Bun
// ignored `crl` entirely through 1.3.14 and implemented it in 1.4.0, so on an
// older runtime these would pass for the wrong reason or fail for a reason
// that is not ours. The normalization suite below is not gated — that part is
// our code and has to hold everywhere.
const doesRuntimeEnforceCRL = await detectCRLEnforcement();

describe('NodeAdapter — crl option (enforcement)', () => {
  const fixtures = getRevocationFixtures();

  // Trust both roots so the unrelated one can be used to exercise bundles and
  // CRL coverage without changing whether the chain itself validates.
  const ca = [fixtures.caCert, fixtures.unrelatedCACert];

  let revokedServer: TlsTestServer;
  let goodServer: TlsTestServer;

  beforeAll(async () => {
    revokedServer = await startTlsTestServerWith(fixtures.revoked);
    goodServer = await startTlsTestServerWith(fixtures.good);
  });

  afterAll(async () => {
    await revokedServer.stop();
    await goodServer.stop();
  });

  const get = async (config: NodeAdapterConfig, server: TlsTestServer) =>
    await new HTTPClient({
      adapter: new NodeAdapter(config),
      baseURL: server.url,
    })
      .get('/api/test')
      .send();

  test('mtls.ca adds to ca rather than replacing it', async () => {
    // The server's CA only through `ca`, and an unrelated one through `mtls.ca`: replaced,
    // `ca` would be gone and the server's certificate untrusted. The server asks for no
    // client certificate, so the mTLS identity is never used.
    const identity = { cert: fixtures.good.cert, key: fixtures.good.key };
    const merged = await get(
      {
        ca: fixtures.caCert,
        mtls: { ...identity, ca: fixtures.unrelatedCACert },
      },
      goodServer,
    );
    expect(merged.status).toBe(200);

    const mtlsOnly = await get(
      { mtls: { ...identity, ca: fixtures.unrelatedCACert } },
      goodServer,
    );
    expect(mtlsOnly.status).toBe(495);
  });

  test.skipIf(!doesRuntimeEnforceCRL)(
    'a revoked certificate is rejected once its CRL is supplied',
    async () => {
      // Baseline first: without the CRL the certificate is perfectly valid, so
      // the CRL is demonstrably what changes the outcome rather than some other
      // property of this leaf.
      const withoutCRL = await get({ ca }, revokedServer);

      expect(withoutCRL.status).toBe(200);

      const withCRL = await get(
        { ca, crl: fixtures.crlRevoked },
        revokedServer,
      );

      expect(withCRL.isFailed).toBe(true);
      expect(withCRL.status).toBe(495);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    'a certificate that was not revoked still connects',
    async () => {
      const res = await get({ ca, crl: fixtures.crlRevoked }, goodServer);

      expect(res.status).toBe(200);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    'a CRL listing nothing revokes nothing',
    async () => {
      const res = await get({ ca, crl: fixtures.crlEmpty }, revokedServer);

      expect(res.status).toBe(200);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    'a concatenated CRL bundle is split, not truncated',
    async () => {
      // THE point of the option. Node reads only the first CRL of a PEM string,
      // so this bundle — unrelated root first, the revoking CRL second — would
      // enforce nothing and fail with UNABLE_TO_GET_CRL instead. Ordering is
      // deliberate: putting the revoking CRL first would pass even unsplit.
      const bundle = fixtures.unrelatedCRL + fixtures.crlRevoked;

      const res = await get({ ca, crl: bundle }, revokedServer);

      expect(res.status).toBe(495);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    'a bundle supplied as a Buffer still enforces',
    async () => {
      // The end-to-end counterpart of the normalization test: readFileSync
      // without an encoding is the default way to load a bundle, and Node
      // reads only its first CRL. Unrelated root first, so the revoking CRL is
      // the one that would be lost.
      const res = await get(
        { ca, crl: Buffer.from(fixtures.unrelatedCRL + fixtures.crlRevoked) },
        revokedServer,
      );

      expect(res.status).toBe(495);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    'a bundle INSIDE an array is split too',
    async () => {
      // The truncation is per string, not per argument, so an array element that
      // is itself a bundle loses everything after its first CRL. A string in an
      // array has to behave exactly like a string passed on its own.
      const res = await get(
        { ca, crl: [fixtures.unrelatedCRL + fixtures.crlRevoked] },
        revokedServer,
      );

      expect(res.status).toBe(495);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    'an array of individual CRLs works unchanged',
    async () => {
      const res = await get(
        { ca, crl: [fixtures.unrelatedCRL, fixtures.crlRevoked] },
        revokedServer,
      );

      expect(res.status).toBe(495);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    "a list's own CRLs are kept whatever a Proxy's has trap answers",
    async () => {
      const crl = new Proxy([fixtures.unrelatedCRL, fixtures.crlRevoked], {
        has: () => false,
      });
      const res = await get({ ca, crl }, revokedServer);

      expect(res.status).toBe(495);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    'a single CRL and a Buffer are passed through',
    async () => {
      const asString = await get(
        { ca, crl: fixtures.crlRevoked },
        revokedServer,
      );
      const asBuffer = await get(
        { ca, crl: Buffer.from(fixtures.crlRevoked) },
        revokedServer,
      );

      expect(asString.status).toBe(495);
      expect(asBuffer.status).toBe(495);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    'a chain with no covering CRL is refused, even unrevoked',
    async () => {
      // X509_V_FLAG_CRL_CHECK_ALL: supplying any CRL demands one for every
      // element of the chain. This certificate was never revoked and its own
      // root has a CRL available — it is refused because the CRL supplied covers
      // a different root. Documented because it is an availability cliff, not a
      // bug: a partial CRL set takes out every root it does not cover.
      const res = await get({ ca, crl: fixtures.unrelatedCRL }, goodServer);

      expect(res.isFailed).toBe(true);
      expect(res.status).toBe(495);
    },
  );

  test.skipIf(!doesRuntimeEnforceCRL)(
    'the CRL is read per request, not captured at construction',
    async () => {
      // The refresh story depends on this: re-passing a CRL has to take effect
      // without rebuilding the adapter, since a revocation set changes far more
      // often than a client does.
      const config: NodeAdapterConfig = { ca, crl: fixtures.crlEmpty };
      const client = new HTTPClient({
        adapter: new NodeAdapter(config),
        baseURL: revokedServer.url,
      });

      expect((await client.get('/api/test').send()).status).toBe(200);

      config.crl = fixtures.crlRevoked;

      expect((await client.get('/api/test').send()).status).toBe(495);
    },
  );
});

describe('NodeAdapter — crl option (normalization)', () => {
  // Not gated on the runtime. Whether a CRL is ENFORCED is the runtime's job;
  // handing Node the shape it can actually read is ours, and that has to hold
  // everywhere — including on a runtime that ignores the option entirely,
  // where an enforcement test would pass for the wrong reason.
  const fixtures = getRevocationFixtures();

  const captureCRL = async (config: NodeAdapterConfig): Promise<unknown> => {
    let captured: unknown;

    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured = options.crl;

      // Minimal stand-in for ClientRequest: capture the options, then fail the
      // request immediately so send() settles without a socket. Only the
      // members the adapter actually touches are provided.
      const req = new EventEmitter();
      const stub = req as unknown as Record<string, unknown>;

      stub.setHeader = () => {};
      stub.getHeaders = () => ({});
      stub.destroy = () => {};
      stub.end = () => {
        queueMicrotask(() =>
          req.emit(
            'error',
            Object.assign(new Error('captured'), { code: 'ECONNRESET' }),
          ),
        );
      };

      return req as unknown as http.ClientRequest;
    }) as unknown as typeof https.request);

    try {
      await new NodeAdapter(config).send({
        requestURL: 'https://crl.test/api',
        method: 'GET',
        headers: {},
      });
    } finally {
      spy.mockRestore();
    }

    return captured;
  };

  test('a cached CRL is never answered with a buffer the caller has since reused', async () => {
    const captured: unknown[] = [];
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured.push(options.crl);
      const req = new EventEmitter();
      const stub = req as unknown as Record<string, unknown>;
      stub.setHeader = () => {};
      stub.getHeaders = () => ({});
      stub.destroy = () => {};
      stub.end = () => {
        queueMicrotask(() =>
          req.emit(
            'error',
            Object.assign(new Error('captured'), { code: 'ECONNRESET' }),
          ),
        );
      };
      return req as unknown as http.ClientRequest;
    }) as unknown as typeof https.request);

    try {
      const first = Buffer.from(fixtures.crlRevoked);
      const config: NodeAdapterConfig = { crl: first };
      const adapter = new NodeAdapter(config);
      const request = {
        requestURL: 'https://crl.test/api',
        method: 'GET' as const,
        headers: {},
      };
      await adapter.send(request);

      // The same bytes in a new buffer, and the old one reused for something else.
      const second = Buffer.from(first);
      config.crl = second;
      first.fill(0x41);
      await adapter.send(request);

      // A copy of its bytes, which reusing `second` cannot change.
      expect(captured.at(-1)).not.toBe(second);
      expect((captured.at(-1) as Buffer).toString('latin1')).toBe(
        fixtures.crlRevoked,
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('a CRL buffer it copies owns its memory from the start, never a slice of a shared pool', async () => {
    const captured: unknown[] = [];
    const requestSpy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured.push(options.crl);
      const req = new EventEmitter();
      const stub = req as unknown as Record<string, unknown>;
      stub.setHeader = () => {};
      stub.getHeaders = () => ({});
      stub.destroy = () => {};
      stub.end = () => {
        queueMicrotask(() =>
          req.emit(
            'error',
            Object.assign(new Error('captured'), { code: 'ECONNRESET' }),
          ),
        );
      };
      return req as unknown as http.ClientRequest;
    }) as unknown as typeof https.request);
    // Node cuts a small `Buffer.from(view)` from a shared pool, at an offset into memory
    // that is not its own, which Bun's `tls` would read from the start. Bun's own copy
    // is not pooled, so it is cut here as Node cuts it.
    const originalFrom = Buffer.from.bind(Buffer) as (
      ...args: unknown[]
    ) => Buffer;
    const fromSpy = spyOn(Buffer, 'from').mockImplementation(((
      value: unknown,
      ...rest: unknown[]
    ) => {
      const made = originalFrom(value, ...rest);
      if (rest.length > 0 || !ArrayBuffer.isView(value)) {
        return made;
      }
      const pool = Buffer.alloc(made.byteLength + 8);
      made.copy(pool, 8);
      return pool.subarray(8);
    }) as unknown as typeof Buffer.from);
    const ownsItsMemory = (value: unknown): boolean =>
      Buffer.isBuffer(value) &&
      value.byteOffset === 0 &&
      value.buffer.byteLength === value.byteLength &&
      value.toString('latin1') === fixtures.crlEmpty;

    try {
      const config: NodeAdapterConfig = { crl: fixtures.crlRevoked };
      const adapter = new NodeAdapter(config);
      const request = {
        requestURL: 'https://crl.test/api',
        method: 'GET' as const,
        headers: {},
      };

      // Read past a byte-order mark, which leaves a view at an offset: copied, and the
      // copy kept is answered again for the same bytes.
      const withBOM = Buffer.alloc(fixtures.crlEmpty.length + 3);
      withBOM.set([0xef, 0xbb, 0xbf]);
      withBOM.write(fixtures.crlEmpty, 3, 'latin1');
      config.crl = withBOM;
      await adapter.send(request);
      await adapter.send(request);

      // Passed through at the start of its memory, then the same bytes at an offset:
      // answered with the copy kept of the first.
      const atStart = Buffer.alloc(fixtures.crlEmpty.length);
      atStart.write(fixtures.crlEmpty, 'latin1');
      config.crl = atStart;
      await adapter.send(request);
      const atOffset = Buffer.alloc(fixtures.crlEmpty.length + 4);
      atOffset.write(fixtures.crlEmpty, 4, 'latin1');
      config.crl = atOffset.subarray(4);
      await adapter.send(request);

      expect(captured).toHaveLength(4);
      expect(captured.map(ownsItsMemory)).toEqual([true, true, true, true]);
      expect(captured[2]).not.toBe(atStart);
      expect((captured[2] as Buffer).equals(atStart)).toBe(true);
    } finally {
      fromSpy.mockRestore();
      requestSpy.mockRestore();
    }
  });

  // Every request's `crl` option, in order; each request then fails without a socket.
  const spyOnCRLRequests = (captured: unknown[]) =>
    spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured.push(options.crl);
      const req = new EventEmitter();
      const stub = req as unknown as Record<string, unknown>;
      stub.setHeader = () => {};
      stub.getHeaders = () => ({});
      stub.destroy = () => {};
      stub.end = () => {
        queueMicrotask(() =>
          req.emit(
            'error',
            Object.assign(new Error('captured'), { code: 'ECONNRESET' }),
          ),
        );
      };
      return req as unknown as http.ClientRequest;
    }) as unknown as typeof https.request);

  test('a CRL buffer is cached by every byte it holds, not the prefix its own size reports', async () => {
    const captured: unknown[] = [];
    const spy = spyOnCRLRequests(captured);

    try {
      // One CRL and a whitespace tail, in a Buffer whose own `byteLength` and `length`
      // report only the CRL. `tls` reads the whole Buffer, tail included.
      const prefixLength = fixtures.crlEmpty.length;
      const tail = '\n'.repeat(16);
      const buffer = Buffer.alloc(prefixLength + tail.length);
      buffer.write(fixtures.crlEmpty + tail, 'latin1');
      const memory = new Uint8Array(buffer.buffer, 0, buffer.byteLength);
      Object.defineProperty(buffer, 'byteLength', { get: () => prefixLength });
      Object.defineProperty(buffer, 'length', { get: () => prefixLength });

      const config: NodeAdapterConfig = { crl: buffer };
      const adapter = new NodeAdapter(config);
      const request = {
        requestURL: 'https://crl.test/api',
        method: 'GET' as const,
        headers: {},
      };
      await adapter.send(request);
      expect(captured.at(-1)).not.toBe(buffer);
      expect((captured.at(-1) as Buffer).equals(buffer)).toBe(true);

      // Only the bytes past the reported size change: no longer a CRL and whitespace, so
      // the value is validated afresh and refused, not answered from the cache.
      memory.set(new TextEncoder().encode('not a crl'), prefixLength + 1);

      const failure = await adapter
        .send(request)
        .catch((error: unknown) => error);

      expect((failure as Error).message).toMatch(/outside any complete/);
      expect(captured).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('a CRL buffer partway into its memory is copied, whatever offset it reports', async () => {
    const captured: unknown[] = [];
    const spy = spyOnCRLRequests(captured);
    // A copy this adapter made: not the caller's object, starting at the start of its
    // memory by its internal slot, which is where Bun's `tls` reads from.
    const isCopyFromStart = (value: unknown, given: Buffer): boolean =>
      value !== given &&
      Buffer.isBuffer(value) &&
      readTypedArrayByteOffset(value) === 0 &&
      value.toString('latin1') === fixtures.crlEmpty;

    try {
      // One CRL eight bytes into its memory, in a Buffer whose own `byteOffset` reports 0.
      const memory = new ArrayBuffer(fixtures.crlEmpty.length + 8);
      const atOffset = Buffer.from(memory, 8, fixtures.crlEmpty.length);
      atOffset.write(fixtures.crlEmpty, 'latin1');
      Object.defineProperty(atOffset, 'byteOffset', { get: () => 0 });

      const config: NodeAdapterConfig = { crl: fixtures.crlRevoked };
      const adapter = new NodeAdapter(config);
      const request = {
        requestURL: 'https://crl.test/api',
        method: 'GET' as const,
        headers: {},
      };

      // Normalized afresh, then answered from the cache.
      config.crl = atOffset;
      await adapter.send(request);
      await adapter.send(request);

      // Another value, then the same bytes passed through at the start of their memory,
      // then the Buffer at an offset again: answered from the cache, with the copy kept of
      // the one passed through.
      config.crl = fixtures.crlRevoked;
      await adapter.send(request);
      const atStart = Buffer.alloc(fixtures.crlEmpty.length);
      atStart.write(fixtures.crlEmpty, 'latin1');
      config.crl = atStart;
      await adapter.send(request);
      config.crl = atOffset;
      await adapter.send(request);

      expect(captured).toHaveLength(5);
      expect(isCopyFromStart(captured[0], atOffset)).toBe(true);
      expect(isCopyFromStart(captured[1], atOffset)).toBe(true);
      expect(captured[3]).not.toBe(atStart);
      expect((captured[3] as Buffer).equals(atStart)).toBe(true);
      expect(isCopyFromStart(captured[4], atOffset)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test('a CRL DataView is read by the bytes it holds, not the window it reports', async () => {
    const captured: unknown[] = [];
    const spy = spyOnCRLRequests(captured);

    try {
      // Eight bytes of non-PEM, then one CRL and a whitespace tail. The DataView covers
      // the CRL and the tail, and its own `byteOffset` and `byteLength` report the start
      // of the memory and the CRL's length alone - a window that holds the non-PEM.
      const lead = 'garbage!';
      const tail = '\n'.repeat(16);
      const text = lead + fixtures.crlEmpty + tail;
      const memory = new Uint8Array(text.length);
      memory.set(Buffer.from(text, 'latin1'));
      const view = new DataView(
        memory.buffer,
        lead.length,
        fixtures.crlEmpty.length + tail.length,
      );
      Object.defineProperty(view, 'byteOffset', { get: () => 0 });
      Object.defineProperty(view, 'byteLength', {
        get: () => fixtures.crlEmpty.length,
      });

      const config: NodeAdapterConfig = { crl: view };
      const adapter = new NodeAdapter(config);
      const request = {
        requestURL: 'https://crl.test/api',
        method: 'GET' as const,
        headers: {},
      };
      await adapter.send(request);

      expect(Buffer.isBuffer(captured.at(-1))).toBe(true);
      expect((captured.at(-1) as Buffer).toString('latin1')).toBe(
        fixtures.crlEmpty + tail,
      );

      // Only the bytes past the CRL change: validated afresh and refused, not answered
      // from the cache.
      memory.set(
        new TextEncoder().encode('not a crl'),
        lead.length + fixtures.crlEmpty.length + 1,
      );
      const failure = await adapter
        .send(request)
        .catch((error: unknown) => error);

      expect((failure as Error).message).toMatch(/outside any complete/);
      expect(captured).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  const countCRLs = (value: unknown): number => {
    const blocks = (text: unknown) =>
      typeof text === 'string'
        ? (text.match(/-----BEGIN X509 CRL-----/g) ?? []).length
        : 1;

    return Array.isArray(value)
      ? value.reduce<number>((total, entry) => total + blocks(entry), 0)
      : blocks(value);
  };

  test('two adapters with different CRLs each parse theirs once, not per request', async () => {
    const requestSpy = spyOn(https, 'request').mockImplementation(((
      _options: https.RequestOptions,
    ) => {
      const req = new EventEmitter();
      const stub = req as unknown as Record<string, unknown>;

      stub.setHeader = () => {};
      stub.getHeaders = () => ({});
      stub.destroy = () => {};
      stub.end = () => {
        queueMicrotask(() =>
          req.emit(
            'error',
            Object.assign(new Error('captured'), { code: 'ECONNRESET' }),
          ),
        );
      };

      return req as unknown as http.ClientRequest;
    }) as unknown as typeof https.request);
    const parseSpy = spyOn(tls, 'createSecureContext');

    try {
      const first = new NodeAdapter({ crl: fixtures.crlEmpty });
      const second = new NodeAdapter({ crl: fixtures.crlRevoked });
      const parsesAfterConstruction = parseSpy.mock.calls.length;

      for (const adapter of [first, second, first, second]) {
        await adapter
          .send({
            requestURL: 'https://crl.test/api',
            method: 'GET',
            headers: {},
          })
          .catch(() => undefined);
      }

      expect(parseSpy.mock.calls.length).toBe(parsesAfterConstruction);
    } finally {
      parseSpy.mockRestore();
      requestSpy.mockRestore();
    }
  });

  test('a two-CRL bundle becomes a two-element array', async () => {
    const captured = await captureCRL({
      crl: fixtures.unrelatedCRL + fixtures.crlRevoked,
    });

    expect(Array.isArray(captured)).toBe(true);
    expect(captured).toHaveLength(2);
    expect(countCRLs(captured)).toBe(2);
  });

  test('a bundle inside an array is flattened, not left truncated', async () => {
    const captured = await captureCRL({
      crl: [fixtures.unrelatedCRL + fixtures.crlRevoked, fixtures.crlEmpty],
    });

    // Two from the bundle plus the standalone one. Without the per-element
    // split this stays length 2 and silently carries only two of the three.
    expect(captured).toHaveLength(3);
    expect(countCRLs(captured)).toBe(3);
  });

  test('a single CRL string is left exactly as it was', async () => {
    const captured = await captureCRL({ crl: fixtures.crlRevoked });

    // Not wrapped in an array: passing it through unchanged keeps Node's own
    // error reporting intact for a malformed value rather than masking it.
    expect(captured).toBe(fixtures.crlRevoked);
  });

  test('a PEM bundle in a Buffer is split, not truncated', async () => {
    // fs.readFileSync('bundle.pem') without an encoding returns a Buffer, and
    // that is the default way to load a file. Its contents are PEM like any
    // other bundle, so Node reads only the first CRL from it — passing Buffers
    // straight through would leave the most ordinary usage silently truncated.
    const captured = await captureCRL({
      crl: Buffer.from(fixtures.unrelatedCRL + fixtures.crlRevoked),
    });

    expect(Array.isArray(captured)).toBe(true);
    expect(captured).toHaveLength(2);
  });

  test('a CRL buffer in a list is copied by the bytes it holds, not an own byteLength it reports', async () => {
    const buffer = Buffer.from(fixtures.crlRevoked);
    Object.defineProperty(buffer, 'byteLength', { value: 10 });
    const captured = (await captureCRL({ crl: [buffer] })) as unknown[];

    const copied = Array.isArray(captured) ? captured[0] : captured;
    expect(Buffer.from(copied as Uint8Array).toString('latin1')).toBe(
      fixtures.crlRevoked,
    );
  });

  test('a Buffer holding one CRL is handed on as a copy of its bytes, which the caller cannot change before tls reads it', async () => {
    const buffer = Buffer.from(fixtures.crlRevoked);
    const captured = await captureCRL({ crl: buffer });

    expect(captured).not.toBe(buffer);
    expect((captured as Buffer).equals(buffer)).toBe(true);
  });

  test('a CRL given as any binary view is read, and passed on as a Buffer', async () => {
    const pem = new TextEncoder().encode(fixtures.crlEmpty);
    // A DataView too: passed on as itself, Bun's tls would refuse it.
    for (const view of [pem, new DataView(pem.buffer)]) {
      const captured = await captureCRL({ crl: view });

      expect(Buffer.isBuffer(captured)).toBe(true);
      expect((captured as Buffer).toString('latin1')).toBe(fixtures.crlEmpty);
    }
    // A truncated PEM block inside a Uint8Array is refused, as it is in a Buffer.
    const truncated = new TextEncoder().encode(
      '-----BEGIN X509 CRL-----\nAAAA\n',
    );
    expect(() => new NodeAdapter({ crl: truncated })).toThrow();
  });

  test('a CRL given as an ArrayBuffer is read as its bytes, as ca reads one', async () => {
    // `await (await fetch(crlURL)).arrayBuffer()` hands over an `ArrayBuffer`.
    const bufferOf = (text: string, isShared: boolean): ArrayBufferLike => {
      const bytes = new TextEncoder().encode(text);
      const memory = isShared
        ? new SharedArrayBuffer(bytes.byteLength)
        : new ArrayBuffer(bytes.byteLength);
      new Uint8Array(memory).set(bytes);
      return memory;
    };

    for (const isShared of [false, true]) {
      const memory = bufferOf(fixtures.crlEmpty, isShared);
      // A view over shared memory too, which Bun's `tls` cannot be handed: a copy is.
      for (const crl of [memory, new Uint8Array(memory)]) {
        const single = await captureCRL({ crl });

        expect(Buffer.isBuffer(single)).toBe(true);
        expect((single as Buffer).toString('latin1')).toBe(fixtures.crlEmpty);
        expect(
          arrayBufferKindOf((single as Buffer).buffer) === 'SharedArrayBuffer',
        ).toBe(false);
      }

      // A bundle in one is split, as it is in a Buffer, and so is one in a list.
      const bundle = bufferOf(
        fixtures.unrelatedCRL + fixtures.crlRevoked,
        isShared,
      );
      for (const crl of [bundle, [bundle]]) {
        const captured = await captureCRL({ crl });

        expect(captured).toHaveLength(2);
        expect(countCRLs(captured)).toBe(2);
      }
    }

    // Read by its bytes, so DER in one is refused as it is in a Buffer.
    expect(
      () =>
        new NodeAdapter({
          crl: new Uint8Array([0x30, 0x82, 0x01, 0x2a]).buffer,
        }),
    ).toThrow('NodeAdapter crl must be PEM');
  });

  test('a CRL Buffer over shared memory is copied when it is answered from the cache', async () => {
    // A Buffer passed through as itself, then the same bytes in shared memory: a cache
    // hit, which passes the buffer now given on only when Bun's `tls` can take it.
    const captured: unknown[] = [];
    const spy = spyOnCRLRequests(captured);

    try {
      const own = Buffer.alloc(fixtures.crlEmpty.length);
      own.write(fixtures.crlEmpty, 'latin1');
      const shared = Buffer.from(new SharedArrayBuffer(own.byteLength));
      own.copy(shared);
      const config: NodeAdapterConfig = { crl: own };
      const adapter = new NodeAdapter(config);
      const request = {
        requestURL: 'https://crl.test/api',
        method: 'GET' as const,
        headers: {},
      };

      await adapter.send(request);
      config.crl = shared;
      await adapter.send(request);

      expect(captured[0]).not.toBe(own);
      expect((captured[0] as Buffer).equals(own)).toBe(true);
      expect(Buffer.isBuffer(captured[1])).toBe(true);
      expect((captured[1] as Buffer).equals(own)).toBe(true);
      expect(
        arrayBufferKindOf((captured[1] as Buffer).buffer) ===
          'SharedArrayBuffer',
      ).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('a CRL in shared memory written while it is validated is cached by the bytes validated, so the next request reads the new list', async () => {
    // As a worker refreshing the list mid-validation would: the old list is validated,
    // and the memory holds the new one by the time a key copied from it is taken.
    const size = Math.max(fixtures.crlEmpty.length, fixtures.crlRevoked.length);
    const shared = Buffer.from(new SharedArrayBuffer(size));
    const fill = (text: string): void => {
      shared.fill(0x0a);
      shared.write(text, 'latin1');
    };
    fill(fixtures.crlEmpty);

    const createSecureContext = tls.createSecureContext;
    let hasRefreshed = false;
    const parseSpy = spyOn(tls, 'createSecureContext').mockImplementation(
      (options) => {
        if (!hasRefreshed) {
          hasRefreshed = true;
          fill(fixtures.crlRevoked);
        }

        return createSecureContext(options);
      },
    );
    const captured: unknown[] = [];
    const requestSpy = spyOnCRLRequests(captured);

    try {
      await new NodeAdapter({ crl: shared }).send({
        requestURL: 'https://crl.test/api',
        method: 'GET',
        headers: {},
      });

      expect(hasRefreshed).toBe(true);
      expect((captured[0] as Buffer).toString('latin1').trim()).toBe(
        fixtures.crlRevoked.trim(),
      );
    } finally {
      requestSpy.mockRestore();
      parseSpy.mockRestore();
    }
  });

  test.each([
    [
      'a list entry in shared memory',
      (): unknown => {
        const shared = Buffer.from(
          new SharedArrayBuffer(fixtures.crlEmpty.length),
        );
        shared.write(fixtures.crlEmpty, 'latin1');
        return [shared];
      },
    ],
    [
      'a Buffer with a byte-order mark',
      (): unknown => Buffer.from('﻿' + fixtures.crlEmpty, 'utf8'),
    ],
  ])(
    'a CRL that is %s is copied once: the copy handed to tls is the one kept for the next request',
    async (_label, makeCRL) => {
      // Set after construction, so the first request is the one that validates it.
      const config: { crl?: never } = {};
      const adapter = new NodeAdapter(config);
      config.crl = makeCRL() as never;
      const captured: unknown[] = [];
      const requestSpy = spyOnCRLRequests(captured);
      const send = () =>
        adapter.send({
          requestURL: 'https://crl.test/api',
          method: 'GET',
          headers: {},
        });

      try {
        await send();
        await send();

        const [first, second] = captured.map((crl) =>
          Array.isArray(crl) ? crl[0] : crl,
        );
        expect(Buffer.isBuffer(first)).toBe(true);
        expect(second).toBe(first);
      } finally {
        requestSpy.mockRestore();
      }
    },
  );

  test('a CRL view over growable shared memory, empty when read, is copied rather than handed to tls once it grows', () => {
    // Grown, and filled with a CRL, by the read of the entry after it.
    const GrowableSharedArrayBuffer = SharedArrayBuffer as unknown as new (
      length: number,
      options: { maxByteLength: number },
    ) => SharedArrayBuffer & { grow(length: number): void };
    const memory = new GrowableSharedArrayBuffer(0, {
      maxByteLength: fixtures.crlEmpty.length,
    });
    const tracking = new Uint8Array(memory);
    const crl: unknown[] = [tracking];
    Object.defineProperty(crl, 1, {
      get() {
        memory.grow(fixtures.crlEmpty.length);
        Buffer.from(memory).write(fixtures.crlEmpty, 'latin1');
        return fixtures.crlEmpty;
      },
      enumerable: true,
    });

    const createSecureContext = tls.createSecureContext;
    let isSharedHandedToTLS = false;
    // Never handed on over shared memory, which takes Bun down.
    const parseSpy = spyOn(tls, 'createSecureContext').mockImplementation(
      (options) => {
        const entries = ([] as unknown[]).concat(options?.crl ?? []);
        if (
          entries.some(
            (entry) =>
              ArrayBuffer.isView(entry) &&
              arrayBufferKindOf(entry.buffer) === 'SharedArrayBuffer',
          )
        ) {
          isSharedHandedToTLS = true;
          throw new Error('shared memory handed to tls');
        }

        return createSecureContext(options);
      },
    );

    try {
      // The view held nothing when it was read: refused as empty bytes are.
      expect(() => new NodeAdapter({ crl: crl as never })).toThrow(
        'NodeAdapter: the `crl` value holds no -----BEGIN X509 CRL----- block',
      );
      expect(isSharedHandedToTLS).toBe(false);
    } finally {
      parseSpy.mockRestore();
    }
  });

  test('a CRL Buffer whose prototype is a Proxy is never asked for it, so the bytes validated are the bytes sent', async () => {
    // Its trap rewrites the buffer to a bundle of two on its second call: after a single
    // CRL was read and validated, before it would be passed on as itself.
    const bundle = fixtures.unrelatedCRL + fixtures.crlRevoked;
    const buffer = Buffer.alloc(bundle.length, 0x0a);
    buffer.write(fixtures.crlEmpty, 'latin1');
    let trapCalls = 0;
    Object.setPrototypeOf(
      buffer,
      new Proxy(Buffer.prototype, {
        getPrototypeOf(target) {
          if (++trapCalls === 2) {
            buffer.write(bundle, 'latin1');
          }

          return Reflect.getPrototypeOf(target);
        },
      }),
    );

    const captured = await captureCRL({ crl: buffer });

    expect(trapCalls).toBe(0);
    expect(
      Buffer.from(captured as Uint8Array)
        .toString('latin1')
        .trim(),
    ).toBe(fixtures.crlEmpty.trim());
  });

  test('a DER Buffer is refused, since Node reads PEM CRLs only', () => {
    // Accepted, it would fail every HTTPS request when the TLS context is built.
    const der = Buffer.from([0x30, 0x82, 0x01, 0x2a, 0x30, 0x81, 0xd1]);

    expect(() => new NodeAdapter({ crl: der })).toThrow(
      'NodeAdapter crl must be PEM',
    );
  });

  test('a Buffer bundle inside an array is split too', async () => {
    const captured = await captureCRL({
      crl: [Buffer.from(fixtures.unrelatedCRL + fixtures.crlRevoked)],
    });

    expect(captured).toHaveLength(2);
  });

  test('a damaged Buffer bundle is refused like a damaged string', async () => {
    let rejection: unknown;

    try {
      await captureCRL({
        crl: Buffer.from(`${fixtures.crlEmpty}\n-----BEGIN X509 CRL----\nQkJC`),
      });
    } catch (error) {
      rejection = error;
    }

    expect((rejection as Error | undefined)?.message).toMatch(
      /outside any complete/,
    );
  });

  test('the same bundle bytes get the same verdict as a string and as a Buffer', async () => {
    const verdict = async (crl: string | Buffer): Promise<string> => {
      try {
        await captureCRL({ crl });
        return 'accepted';
      } catch (error) {
        return (error as Error).message;
      }
    };
    // A second file saved with a byte-order mark, concatenated after the first.
    const withBOM = `${fixtures.crlEmpty}\n\uFEFF${fixtures.crlRevoked}`;
    // A non-breaking space between blocks, which is no ASCII whitespace.
    const withNBSP = `${fixtures.crlEmpty}\n\u00A0\n${fixtures.crlRevoked}`;

    expect(await verdict(withBOM)).toBe('accepted');
    expect(await verdict(Buffer.from(withBOM, 'utf8'))).toBe('accepted');
    expect(await verdict(withNBSP)).toMatch(/outside any complete/);
    expect(await verdict(Buffer.from(withNBSP, 'utf8'))).toMatch(
      /outside any complete/,
    );
  });

  test('a single CRL with a byte-order mark outside it is handed over without the mark', async () => {
    for (const crl of [
      `\n\uFEFF${fixtures.crlEmpty}`,
      Buffer.from(`\n\uFEFF${fixtures.crlEmpty}`, 'utf8'),
    ]) {
      const captured = await captureCRL({ crl });

      expect(captured).toEqual([fixtures.crlEmpty.trim()]);
    }
  });

  test('an array of single CRLs keeps its entries', async () => {
    const captured = await captureCRL({
      crl: [fixtures.crlRevoked, fixtures.unrelatedCRL],
    });

    expect(captured).toEqual([fixtures.crlRevoked, fixtures.unrelatedCRL]);
  });

  test('a hole in a crl list is refused as an undefined entry is, wherever it falls', () => {
    // Skipped, `[old, <hole>]` would enforce the stale CRL alone where `[old, new]`
    // revokes the server's certificate.
    const refusal =
      'NodeAdapter crl must be a string, binary data such as a Buffer, or an array of them (got undefined)';
    const trailing: string[] = [fixtures.crlEmpty];
    trailing.length = 2;
    const leading: string[] = [];
    leading[1] = fixtures.crlRevoked;

    expect(() => new NodeAdapter({ crl: trailing })).toThrow(refusal);
    expect(() => new NodeAdapter({ crl: leading })).toThrow(refusal);
    expect(
      () =>
        new NodeAdapter({
          crl: [fixtures.crlEmpty, undefined as unknown as string],
        }),
    ).toThrow(refusal);
  });

  test('a string with no CRL armour at all is refused', async () => {
    // Refused here rather than passed through for Node to reject with
    // ERR_CRYPTO_OPERATION_FAILED, so the message names the actual problem.
    // A non-PEM string is never valid here — DER belongs in a Buffer, which
    // skips this path entirely.
    let rejection: unknown;

    try {
      await captureCRL({ crl: 'NOT-A-CRL' });
    } catch (error) {
      rejection = error;
    }

    expect((rejection as Error | undefined)?.message).toMatch(
      /outside any complete/,
    );
  });

  test('a truncated CRL in a bundle is refused, not dropped', async () => {
    // Splitting returns only the COMPLETE blocks, so a cut-short entry would
    // otherwise disappear and the caller would enforce a set they never
    // supplied — with the intact CRLs still applied, which is what makes it
    // silent. Passing the string through unsplit is no better: Node reads the
    // first CRL and ignores the damage just as quietly.
    const truncated =
      fixtures.crlEmpty +
      '-----BEGIN X509 CRL-----\nMIIBzzCCAXUCAQEwCgYIKoZIzj0EAwIw';

    let rejection: unknown;

    try {
      await captureCRL({ crl: truncated });
    } catch (error) {
      rejection = error;
    }

    expect((rejection as Error | undefined)?.message).toMatch(
      /outside any complete/,
    );
  });

  test('a clipped CRL followed by a complete one is refused, at construction too', async () => {
    // The clipped block's BEGIN pairs with the next block's END, so the framing
    // check alone sees two complete-looking blocks and no residue. Node then
    // fails to parse it on every HTTPS request, retried as a network error.
    const lines = fixtures.unrelatedCRL.trim().split('\n');
    const clippedBundle =
      lines.slice(0, 3).join('\n') + '\n' + fixtures.crlRevoked;

    expect(() => new NodeAdapter({ crl: clippedBundle })).toThrow(
      /could not be parsed/,
    );

    let rejection: unknown;

    try {
      await captureCRL({ crl: clippedBundle });
    } catch (error) {
      rejection = error;
    }

    expect((rejection as Error | undefined)?.message).toMatch(
      /could not be parsed/,
    );
  });

  test('a DAMAGED delimiter is refused, not just an exact one', async () => {
    // The check cannot be a search for well-formed armour. A delimiter that
    // lost or gained a hyphen still marks a CRL that was cut short, but it
    // matches no exact-string search — so the entry would be dropped and the
    // bundle would enforce silently with one CRL missing. Every one of these
    // produces blocks.length === 1 and would pass an exact-armour check.
    const damaged = [
      '----BEGIN X509 CRL-----\nQkJCQg==', // one hyphen short
      '------BEGIN X509 CRL-----\nQkJCQg==', // one too many
      '-----BEGIN X509 CRL----\nQkJCQg==', // clipped tail
      '-----END X509 CRL-----', // footer with no header
      '-----BEG1N X509 CRL-----\nQkJCQg==', // mangled keyword
    ];

    for (const suffix of damaged) {
      let rejection: unknown;

      try {
        await captureCRL({ crl: `${fixtures.crlEmpty}\n${suffix}` });
      } catch (error) {
        rejection = error;
      }

      expect((rejection as Error | undefined)?.message).toMatch(
        /outside any complete/,
      );
    }
  });

  test('a lone truncated CRL is refused too', async () => {
    // No complete block at all, so nothing would be split — but the caller
    // still handed over something broken, and saying so beats letting it
    // through for Node to reject with a less specific error.
    let rejection: unknown;

    try {
      await captureCRL({ crl: '-----BEGIN X509 CRL-----\nMIIBzzCCAXUCAQEw' });
    } catch (error) {
      rejection = error;
    }

    expect((rejection as Error | undefined)?.message).toMatch(
      /outside any complete/,
    );
  });

  test('a bundle of headers with no footers is refused promptly', () => {
    // Each header's block ends at the first footer after it; with none left, a lazy
    // `BEGIN[\s\S]*?END` regex scans from every remaining header to the end of the
    // string, which takes about 10 seconds on this bundle; split in one pass, it takes
    // about a millisecond.
    const crl = `${fixtures.crlEmpty}\n${'-----BEGIN X509 CRL-----\n'.repeat(32_000)}`;
    const startedAt = performance.now();

    expect(() => new NodeAdapter({ crl })).toThrow(/outside any complete/);
    expect(performance.now() - startedAt).toBeLessThan(2000);
  });

  test('anything outside a complete block is refused', async () => {
    // The rule is exact: PEM blocks separated by whitespace, nothing else. A
    // heuristic that admits commentary while still catching a truncated CRL
    // swaps one failure for the other however it is narrowed — an exact-armour
    // search misses `----BEGIN`, any-triple-hyphen refuses a Markdown rule,
    // fused-hyphens refuse an issuer CN of `ACME---Production`. A parser cannot
    // tell prose from half a CRL, so neither is accepted.
    const rejected = [
      '----BEGIN X509 CRL-----\nQkJCQg==', // one hyphen short
      '------BEGIN X509 CRL-----\nQkJCQg==', // one too many
      '-----BEGIN X509 CRL----\nQkJCQg==', // clipped tail
      '-----BEG1N X509 CRL-----\nQkJCQg==', // mangled keyword
      '-----END X509 CRL-----', // footer with no header
      'QkJCQg==', // a body whose armour is gone entirely
      'Certificate Revocation List (CRL):', // decoded `-text` header
      '--- CRL export ---', // commentary
    ];

    for (const suffix of rejected) {
      let rejection: unknown;

      try {
        await captureCRL({ crl: `${fixtures.crlEmpty}\n${suffix}` });
      } catch (error) {
        rejection = error;
      }

      expect((rejection as Error | undefined)?.message).toMatch(
        /outside any complete/,
      );
    }
  });

  test('whitespace between and around blocks is fine', async () => {
    // What every producer of a bundle actually emits: blocks separated by
    // newlines, sometimes with trailing whitespace. This has to keep working
    // or the exact rule would be useless.
    const captured = await captureCRL({
      crl: `\n  ${fixtures.crlEmpty}\n\n\t${fixtures.unrelatedCRL}\n  \n`,
    });

    expect(captured).toHaveLength(2);
  });

  test('no crl option means no crl in the request', async () => {
    const captured = await captureCRL({});

    expect(captured).toBeUndefined();
  });

  test('each entry of a crl array is read once per request, so the value cached is the value validated', async () => {
    // Answers one CRL on its first read and another on every read after.
    let reads = 0;
    const crl = new Proxy([fixtures.crlEmpty], {
      get(target, key, receiver) {
        if (key === '0') {
          reads++;

          return reads === 1 ? fixtures.crlEmpty : fixtures.crlRevoked;
        }

        return Reflect.get(target, key, receiver) as unknown;
      },
    });

    // Once to construct, once for the request.
    const captured = await captureCRL({ crl });

    expect(reads).toBe(2);
    // The request's own read, normalized - not the one construction validated, cached
    // under a key read a second time.
    expect(captured).toEqual([fixtures.crlRevoked]);
  });
});

// ---------------------------------------------------------------------------
// TLS identity on a redirect hop
// ---------------------------------------------------------------------------

interface IdentityCerts {
  caCert: string;
  /** Server leaf with DNS:localhost and IP:127.0.0.1 SANs. */
  server: { cert: string; key: string };
  /** Server leaf with only a DNS:localhost SAN, so dialing by IP needs `servername`. */
  serverDnsOnly: { cert: string; key: string };
  /** Client leaf issued by the same CA, so a server trusting `caCert` authorizes it. */
  client: { cert: string; key: string };
}

let cachedIdentityCerts: IdentityCerts | null = null;

/**
 * The shared helper issues server leaves only. These tests need a *client* leaf from a CA
 * the servers trust, so the servers can say whether the adapter presented it; generated
 * once per process with the same openssl flow the helper uses.
 */
function getIdentityCerts(): IdentityCerts {
  if (cachedIdentityCerts) {
    return cachedIdentityCerts;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-identity-'));

  try {
    const p = (name: string) => path.join(dir, name);
    const run = (cmd: string) => execSync(cmd, { stdio: 'pipe' });
    const read = (name: string) => fs.readFileSync(p(name), 'utf8');

    fs.writeFileSync(
      p('san-full.cnf'),
      '[SAN]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n',
    );
    fs.writeFileSync(p('san-dns.cnf'), '[SAN]\nsubjectAltName=DNS:localhost\n');

    run(
      `openssl ecparam -genkey -name prime256v1 -noout -out "${p('ca.key')}"`,
    );
    run(
      `openssl req -new -x509 -days 1 -key "${p('ca.key')}" -out "${p('ca.crt')}" -subj "/CN=Identity Test CA"`,
    );

    const issue = (name: string, subject: string, sanFile?: string) => {
      run(
        `openssl ecparam -genkey -name prime256v1 -noout -out "${p(`${name}.key`)}"`,
      );
      run(
        `openssl req -new -key "${p(`${name}.key`)}" -out "${p(`${name}.csr`)}" -subj "/CN=${subject}"`,
      );
      run(
        `openssl x509 -req -days 1 -in "${p(`${name}.csr`)}" -CA "${p('ca.crt')}" -CAkey "${p('ca.key')}" -CAcreateserial -out "${p(`${name}.crt`)}"${sanFile ? ` -extensions SAN -extfile "${p(sanFile)}"` : ''}`,
      );

      return { cert: read(`${name}.crt`), key: read(`${name}.key`) };
    };

    cachedIdentityCerts = {
      caCert: read('ca.crt'),
      server: issue('server', 'localhost', 'san-full.cnf'),
      serverDnsOnly: issue('server-dns', 'localhost', 'san-dns.cnf'),
      client: issue('client', 'identity-test-client'),
    };

    return cachedIdentityCerts;
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

/** What one TLS server observed on each request it answered. */
interface ObservedTLSRequest {
  path: string;
  /** Whether a client certificate chaining to the server's `ca` was presented. */
  authorized: boolean;
  /** The SNI name the client sent, if any. */
  servername: string | undefined;
}

interface IdentityTestServer {
  url: string;
  observed: ObservedTLSRequest[];
  stop: () => Promise<void>;
}

/**
 * An HTTPS server that asks for a client certificate without requiring one, records what
 * each request presented, and answers with whatever `respond` decides.
 */
function startIdentityServer(
  leaf: { cert: string; key: string },
  respond: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    self: () => IdentityTestServer,
  ) => void,
): Promise<IdentityTestServer> {
  const { caCert } = getIdentityCerts();
  const observed: ObservedTLSRequest[] = [];

  return new Promise((resolve, reject) => {
    let self: IdentityTestServer;

    const server = https.createServer(
      {
        cert: leaf.cert,
        key: leaf.key,
        ca: caCert,
        requestCert: true,
        rejectUnauthorized: false,
      },
      (req, res) => {
        const socket = req.socket as Socket & {
          authorized?: boolean;
          servername?: string;
        };

        observed.push({
          path: req.url ?? '',
          authorized: socket.authorized === true,
          servername:
            typeof socket.servername === 'string'
              ? socket.servername
              : undefined,
        });

        respond(req, res, () => self);
      },
    );

    server.on('error', reject);

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };

      self = {
        url: `https://127.0.0.1:${port}`,
        observed,
        stop: () =>
          new Promise<void>((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      };

      resolve(self);
    });
  });
}

describe('NodeAdapter — TLS identity is not presented on a cross-origin redirect hop', () => {
  let certs: IdentityCerts;
  // `target` answers 200 to anything. `origin` redirects `/hop` to `target` (a different
  // port, so a different origin), `/same` to its own `/landed`, and answers 200 elsewhere.
  let target: IdentityTestServer;
  let origin: IdentityTestServer;

  beforeAll(async () => {
    certs = getIdentityCerts();

    target = await startIdentityServer(certs.server, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ landed: 'target' }));
    });

    origin = await startIdentityServer(certs.server, (req, res, self) => {
      if (req.url === '/hop') {
        res.writeHead(302, { location: `${target.url}/landed` });
        res.end();

        return;
      }

      if (req.url === '/same') {
        res.writeHead(302, { location: `${self().url}/landed` });
        res.end();

        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ landed: 'origin' }));
    });
  });

  afterAll(async () => {
    await origin.stop();
    await target.stop();
  });

  test('the client certificate reaches the origin the caller addressed but not the hop', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter({
        mtls: {
          cert: certs.client.cert,
          key: certs.client.key,
          ca: certs.caCert,
        },
      }),
      baseURL: origin.url,
      followRedirects: true,
    });

    const res = await client.get('/hop').send<{ landed: string }>();

    // The hop itself went through: `target` presents a leaf from the same private CA, and
    // that CA is configured only through `mtls.ca`, so the trust anchor still applied to
    // the hop even though the identity did not.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ landed: 'target' });
    expect(res.redirectHistory).toEqual([`${target.url}/landed`]);

    const first = origin.observed.find((entry) => entry.path === '/hop');
    const second = target.observed.find((entry) => entry.path === '/landed');

    expect(first?.authorized).toBe(true);
    expect(second?.authorized).toBe(false);
  });

  test('a same-origin redirect keeps presenting the client certificate', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter({
        mtls: {
          cert: certs.client.cert,
          key: certs.client.key,
          ca: certs.caCert,
        },
      }),
      baseURL: origin.url,
      followRedirects: true,
    });

    const res = await client.get('/same').send<{ landed: string }>();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ landed: 'origin' });

    const landed = origin.observed.filter((entry) => entry.path === '/landed');

    expect(landed).toHaveLength(1);
    expect(landed[0].authorized).toBe(true);
  });

  test('driven directly, initialURL decides: absent or same-origin presents it, cross-origin withholds it', async () => {
    const adapter = new NodeAdapter({
      mtls: {
        cert: certs.client.cert,
        key: certs.client.key,
        ca: certs.caCert,
      },
    });

    const countBefore = target.observed.length;

    const direct = await adapter.send(
      makeAdapterRequest(`${target.url}/direct`),
    );
    const sameOrigin = await adapter.send(
      makeAdapterRequest(`${target.url}/same-origin`, {
        initialURL: `${target.url}/somewhere-else`,
      }),
    );
    const crossOrigin = await adapter.send(
      makeAdapterRequest(`${target.url}/cross-origin`, {
        initialURL: `${origin.url}/start`,
      }),
    );

    expect(direct.status).toBe(200);
    expect(sameOrigin.status).toBe(200);
    expect(crossOrigin.status).toBe(200);

    const seen = target.observed.slice(countBefore);

    expect(seen.map((entry) => [entry.path, entry.authorized])).toEqual([
      ['/direct', true],
      ['/same-origin', true],
      ['/cross-origin', false],
    ]);
  });

  test('an unparseable initialURL fails closed and withholds the identity', async () => {
    const adapter = new NodeAdapter({
      mtls: {
        cert: certs.client.cert,
        key: certs.client.key,
        ca: certs.caCert,
      },
    });

    const countBefore = target.observed.length;

    const res = await adapter.send(
      makeAdapterRequest(`${target.url}/unparseable`, {
        initialURL: 'not a url',
      }),
    );

    expect(res.status).toBe(200);
    expect(target.observed.slice(countBefore)).toEqual([
      { path: '/unparseable', authorized: false, servername: undefined },
    ]);
  });
});

describe('NodeAdapter — servername is not sent on a cross-origin redirect hop', () => {
  // Both servers present a DNS-only leaf and are dialed by IP, so a connection only
  // verifies when `servername: 'localhost'` is sent. The hop must therefore fail: the
  // configured name belongs to the origin the caller addressed, not to wherever a
  // `Location` header points.
  let certs: IdentityCerts;
  let target: IdentityTestServer;
  let origin: IdentityTestServer;

  beforeAll(async () => {
    certs = getIdentityCerts();

    target = await startIdentityServer(certs.serverDnsOnly, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ landed: 'target' }));
    });

    origin = await startIdentityServer(certs.serverDnsOnly, (_req, res) => {
      res.writeHead(302, { location: `${target.url}/landed` });
      res.end();
    });
  });

  afterAll(async () => {
    await origin.stop();
    await target.stop();
  });

  test('the hop is verified against its own host, not the configured servername', async () => {
    const client = new HTTPClient({
      adapter: new NodeAdapter({ ca: certs.caCert, servername: 'localhost' }),
      baseURL: origin.url,
      followRedirects: true,
    });

    const targetCountBefore = target.observed.length;
    const res = await client.get('/hop').send();

    // The first hop verified through the configured name...
    const first = origin.observed.find((entry) => entry.path === '/hop');

    expect(first?.servername).toBe('localhost');

    // ...and the cross-origin hop did not get it: dialed by IP against a DNS-only leaf
    // with no SNI override, the handshake fails on the altname check, and the target
    // never sees a request.
    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(true);
    expect(res.redirectHistory).toEqual([`${target.url}/landed`]);
    expect(target.observed.length).toBe(targetCountBefore);
  });

  test('driven directly, the same target verifies with servername unless initialURL is cross-origin', async () => {
    const adapter = new NodeAdapter({
      ca: certs.caCert,
      servername: 'localhost',
    });

    const countBefore = target.observed.length;

    const direct = await adapter.send(
      makeAdapterRequest(`${target.url}/direct`),
    );
    const sameOrigin = await adapter.send(
      makeAdapterRequest(`${target.url}/same-origin`, {
        initialURL: `${target.url}/start`,
      }),
    );
    const crossOrigin = await adapter.send(
      makeAdapterRequest(`${target.url}/cross-origin`, {
        initialURL: `${origin.url}/start`,
      }),
    );

    expect(direct.status).toBe(200);
    expect(sameOrigin.status).toBe(200);

    // A TLS verification failure resolves as 495, the adapter's certificate-error status.
    expect(crossOrigin.status).toBe(495);
    expect(crossOrigin.isTransportError).toBe(true);

    expect(
      target.observed
        .slice(countBefore)
        .map((entry) => [entry.path, entry.servername]),
    ).toEqual([
      ['/direct', 'localhost'],
      ['/same-origin', 'localhost'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Abort listeners come off the signal once the request has settled
// ---------------------------------------------------------------------------

describe('NodeAdapter — abort listeners are released when the request settles', () => {
  let server: TestServer;

  beforeAll(() => {
    server = startTestServer();
  });

  afterAll(async () => {
    await server.stop();
  });

  /**
   * Counts the `'abort'` listeners the adapter adds to and removes from a signal.
   * Net zero means every listener the request attached came off again.
   */
  function watchSignal() {
    const controller = new AbortController();
    const added = spyOn(controller.signal, 'addEventListener');
    const removed = spyOn(controller.signal, 'removeEventListener');

    return {
      controller,
      signal: controller.signal,
      counts: () => ({
        added: added.mock.calls.filter(([type]) => type === 'abort').length,
        removed: removed.mock.calls.filter(([type]) => type === 'abort').length,
      }),
    };
  }

  test('a bodiless GET leaves no listener behind', async () => {
    const watched = watchSignal();

    const res = await new NodeAdapter().send(
      makeAdapterRequest(`${server.url}/api/test`, { signal: watched.signal }),
    );

    expect(res.status).toBe(200);
    expect(res.requestBodySettled).toBeUndefined();

    const counts = watched.counts();

    expect(counts.added).toBe(1);
    expect(counts.removed).toBe(counts.added);
  });

  test('a bodied POST leaves no listener behind once the upload has settled too', async () => {
    const watched = watchSignal();

    const res = await new NodeAdapter().send(
      makeAdapterRequest(`${server.url}/api/raw-upload-hash`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'x'.repeat(64 * 1024),
        signal: watched.signal,
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.requestBodySettled).toBeUndefined();

    const counts = watched.counts();

    expect(counts.added).toBe(1);
    expect(counts.removed).toBe(counts.added);
  });

  test('a streamed response adds no listener of its own and leaves none behind', async () => {
    const watched = watchSignal();
    const { stream, getBytes } = makeMemoryWritable();

    const res = await new NodeAdapter().send(
      makeAdapterRequest(`${server.url}/api/binary`, {
        signal: watched.signal,
        streamResponse: () => stream,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.isStreamed).toBe(true);
    expect(getBytes().length).toBe(2048);

    const counts = watched.counts();

    // The request's own abort listener, which fires the factory's stream signal too.
    expect(counts.added).toBe(1);
    expect(counts.removed).toBe(counts.added);
  });

  test('a failed request releases its listeners too', async () => {
    const watched = watchSignal();

    const res = await new NodeAdapter().send(
      makeAdapterRequest('http://127.0.0.1:1/unreachable', {
        signal: watched.signal,
      }),
    );

    expect(res.status).toBe(0);
    expect(res.isTransportError).toBe(true);

    const counts = watched.counts();

    expect(counts.added).toBe(1);
    expect(counts.removed).toBe(counts.added);
  });

  test('a rejected request releases its listeners too', async () => {
    const watched = watchSignal();

    let caught: Error | undefined;

    try {
      await new NodeAdapter().send(
        makeAdapterRequest(`${server.url}/api/test`, {
          signal: watched.signal,
          streamResponse: () => {
            throw new Error('factory refused');
          },
        }),
      );
    } catch (error) {
      caught = error as Error;
    }

    expect(caught?.message).toBe('factory refused');

    const counts = watched.counts();

    expect(counts.added).toBe(1);
    expect(counts.removed).toBe(counts.added);
  });

  test('the listener stays on while an early-answered upload is still going, so the attempt signal can still tear it down', async () => {
    const net = await import('node:net');

    // The same shape as "an early response with a stalled upload tears the request
    // down": the server answers and stops reading, so the write parks for good. Here the
    // teardown is asked for through the signal *after* `send()` has resolved - which is
    // what the client's settle deadline does - and must land well inside the watchdog's
    // five-second grace, which is the only other thing that would end the upload.
    const socketServer = net.createServer((socket) => {
      socket.on('error', () => {
        // The teardown reaches this side as a reset.
      });

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 413 Payload Too Large\r\nConnection: keep-alive\r\nContent-Length: 3\r\n\r\nno!',
        );
        socket.pause();
      });
    });

    await new Promise<void>((done) => {
      socketServer.listen(0, '127.0.0.1', done);
    });

    const { port } = socketServer.address() as { port: number };
    const watched = watchSignal();

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        body: 'x'.repeat(8 * 1024 * 1024),
        signal: watched.signal,
      });

      expect(res.status).toBe(413);

      // Resolved, but the upload is still outstanding: nothing has been released yet.
      expect(watched.counts()).toEqual({ added: 1, removed: 0 });

      watched.controller.abort();

      const outcome = await res.requestBodySettled;

      // Ended by the abort: the watchdog would end it as a stall, in words of its own.
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).name).toBe('AbortError');
      expect((outcome as Error).message).toBe('Request aborted');

      // Both sides have settled now, so the listener has been taken off.
      expect(watched.counts()).toEqual({ added: 1, removed: 1 });
    } finally {
      socketServer.close();
    }
  }, 20000);

  test("an abort after a streamed body finished, while the upload is still going, leaves the factory's signal alone", async () => {
    // A carrier whose dispatch walks a snapshot of its listeners, as an EventEmitter does:
    // one taken off during the dispatch still runs, so a second listener on it would fire
    // the factory's signal over the completed body.
    const net = await import('node:net');

    // Answers a complete 200 at once and stops reading, so the upload parks while the
    // streamed body has already finished.
    const socketServer = net.createServer((socket) => {
      socket.on('error', () => {
        // The teardown reaches this side as a reset.
      });

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 3\r\n\r\nabc',
        );
        socket.pause();
      });
    });

    await new Promise<void>((done) => {
      socketServer.listen(0, '127.0.0.1', done);
    });

    const { port } = socketServer.address() as { port: number };
    let listeners: Array<() => void> = [];
    let isAborted = false;
    const carrier = {
      get aborted() {
        return isAborted;
      },
      reason: undefined,
      addEventListener(_type: string, listener: () => void) {
        listeners.push(listener);
      },
      removeEventListener(_type: string, listener: () => void) {
        listeners = listeners.filter((each) => each !== listener);
      },
    };
    const { stream, getBytes } = makeMemoryWritable();
    let factorySignal: AbortSignal | undefined;

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        body: 'x'.repeat(8 * 1024 * 1024),
        signal: carrier as unknown as AbortSignal,
        streamResponse: (_info, { signal }) => {
          factorySignal = signal;
          return stream;
        },
      });

      expect(res.isStreamed).toBe(true);
      expect(new TextDecoder().decode(getBytes())).toBe('abc');

      // The client's settle deadline tears the upload down this way.
      isAborted = true;
      for (const listener of [...listeners]) {
        listener();
      }

      expect(await res.requestBodySettled).toBeInstanceOf(Error);
      // A factory that deletes its file on abort keeps the completed download.
      expect(factorySignal?.aborted).toBe(false);
    } finally {
      socketServer.close();
    }
  }, 20000);
});

test('rejects malformed initial CRLs before any request or retry', () => {
  expect(() => new NodeAdapter({ crl: 'garbage' })).toThrow();
});

test('a refreshed CRL that fails validation is a non-retryable adapter_error', async () => {
  // Whitespace passes the constructor's check; the refresh is what is malformed. It is
  // normalized per request, and its failure must not be retried as a network error.
  const config: NodeAdapterConfig = { crl: getRevocationFixtures().crlEmpty };
  const adapter = new NodeAdapter(config);
  const requestSpy = spyOn(https, 'request');
  let attempts = 0;

  config.crl = 'not a crl';

  try {
    const builder = new HTTPClient({ adapter })
      .get('https://crl.test/api')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 1 })
      .onAttemptEnd(() => {
        attempts++;
      });

    const res = await builder.send();

    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(false);
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.isRetriesExhausted).toBe(false);
    expect(builder.error?.cause?.message).toMatch(/outside any complete/);
    expect(attempts).toBe(1);
    expect(requestSpy).not.toHaveBeenCalled();
  } finally {
    requestSpy.mockRestore();
  }
});

test.each(['ca', 'crl'] as const)(
  'a refreshed %s list whose length is refused is a non-retryable adapter_error',
  async (option) => {
    const config: NodeAdapterConfig = {};
    const adapter = new NodeAdapter(config);
    const requestSpy = spyOn(https, 'request');
    let attempts = 0;
    const list: string[] = [];
    list.length = MAX_COPIED_ARRAY_LENGTH + 1;

    config[option] = list;

    try {
      const builder = new HTTPClient({ adapter })
        .get('https://trust.test/api')
        .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 1 })
        .onAttemptEnd(() => {
          attempts++;
        });

      const res = await builder.send();

      expect(res.isFailed).toBe(true);
      expect(builder.error?.code).toBe('adapter_error');
      expect(builder.error?.cause?.message).toBe(
        `NodeAdapter ${option} has a length over ${String(MAX_COPIED_ARRAY_LENGTH)} (got ${String(MAX_COPIED_ARRAY_LENGTH + 1)})`,
      );
      expect(attempts).toBe(1);
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
    }
  },
);

test('a caller throw while a refreshed CRL is normalized stays retryable and untagged', async () => {
  // Not the adapter's validation refusal: caller code run by the normalization threw.
  // It keeps the usual retryable adapter-error path, and the caller's error object is
  // not given the adapter's terminal flag.
  const failure = new Error('crl source not ready');
  const config: NodeAdapterConfig = { crl: getRevocationFixtures().crlEmpty };
  const adapter = new NodeAdapter(config);
  const requestSpy = spyOn(https, 'request');
  let attempts = 0;

  // An array whose element is read through a getter, which is caller code.
  const throwingEntries: string[] = [];
  Object.defineProperty(throwingEntries, 0, {
    get: (): string => {
      throw failure;
    },
    enumerable: true,
  });
  config.crl = throwingEntries;

  try {
    const builder = new HTTPClient({ adapter })
      .get('https://crl.test/api')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 })
      .onAttemptEnd(() => {
        attempts++;
      });

    const res = await builder.send();

    expect(res.isFailed).toBe(true);
    expect(attempts).toBe(3);
    expect(builder.error?.cause).toBe(failure);
    expect(
      Object.getOwnPropertyNames(failure).includes(
        NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG,
      ),
    ).toBe(false);
    expect(requestSpy).not.toHaveBeenCalled();
  } finally {
    requestSpy.mockRestore();
  }
});

test('a refreshed CRL list with a hole is refused as configuration, not retried', async () => {
  const fixtures = getRevocationFixtures();
  const config: NodeAdapterConfig = { crl: fixtures.crlEmpty };
  const adapter = new NodeAdapter(config);
  const requestSpy = spyOn(https, 'request');
  let attempts = 0;
  const holey: string[] = [fixtures.crlEmpty];
  holey.length = 2;
  config.crl = holey;

  try {
    const builder = new HTTPClient({ adapter })
      .get('https://crl.test/api')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 })
      .onAttemptEnd(() => {
        attempts++;
      });

    const res = await builder.send();

    expect(res.isFailed).toBe(true);
    expect(attempts).toBe(1);
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.cause?.message).toBe(
      'NodeAdapter crl must be a string, binary data such as a Buffer, or an array of them (got undefined)',
    );
    expect(requestSpy).not.toHaveBeenCalled();
  } finally {
    requestSpy.mockRestore();
  }
});

test('a refreshed CRL of the wrong kind is refused as configuration, not retried', async () => {
  const config: NodeAdapterConfig = { crl: getRevocationFixtures().crlEmpty };
  const adapter = new NodeAdapter(config);
  const requestSpy = spyOn(https, 'request');
  let attempts = 0;
  // A cache cleared to `null` between requests.
  config.crl = null as unknown as string;

  try {
    const builder = new HTTPClient({ adapter })
      .get('https://crl.test/api')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 })
      .onAttemptEnd(() => {
        attempts++;
      });

    const res = await builder.send();

    expect(res.isFailed).toBe(true);
    expect(attempts).toBe(1);
    expect(builder.error?.cause?.message).toBe(
      'NodeAdapter crl must be a string, binary data such as a Buffer, or an array of them (got null)',
    );
    expect(requestSpy).not.toHaveBeenCalled();
  } finally {
    requestSpy.mockRestore();
  }
});

test.each([
  ['Buffer', (memory: ArrayBuffer) => Buffer.from(memory)],
  ['Uint8Array', (memory: ArrayBuffer) => new Uint8Array(memory)],
  ['DataView', (memory: ArrayBuffer) => new DataView(memory)],
] as const)(
  'a refreshed CRL %s over a detached buffer is refused as configuration, not retried',
  async (_kind, viewOf) => {
    const config: NodeAdapterConfig = { crl: getRevocationFixtures().crlEmpty };
    const adapter = new NodeAdapter(config);
    const requestSpy = spyOn(https, 'request');
    let attempts = 0;
    const memory = new ArrayBuffer(16);
    const view = viewOf(memory);
    structuredClone(memory, { transfer: [memory] });
    config.crl = view;

    try {
      const builder = new HTTPClient({ adapter })
        .get('https://crl.test/api')
        .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 })
        .onAttemptEnd(() => {
          attempts++;
        });

      const res = await builder.send();

      expect(res.isFailed).toBe(true);
      expect(attempts).toBe(1);
      expect(builder.error?.cause?.message).toStartWith(
        'NodeAdapter: the `crl` value holds no -----BEGIN X509 CRL----- block',
      );
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
    }
  },
);

describe('NodeAdapter upload finalization', () => {
  test.each(['string', 'bytes', 'multipart'] as const)(
    '%s upload reports req.end failure after accepting all body bytes',
    async (kind) => {
      const failure = new Error('request end failed');
      const chunks: Buffer[] = [];
      const req = new MockClientRequest((data, callback) => {
        chunks.push(Buffer.from(data));
        callback?.(null);
        return true;
      });
      const endSpy = spyOn(req, 'end').mockImplementation(() => {
        // All writes succeeded. Finalizing the request is still part of the upload,
        // so its failure must win over a premature successful body settlement.
        expect(Buffer.concat(chunks).toString()).toContain('payload');
        throw failure;
      });
      const requestSpy = spyOn(http, 'request').mockImplementation(
        () => req as unknown as http.ClientRequest,
      );
      const form = new FormData();
      form.append('field', 'payload');
      const body =
        kind === 'multipart'
          ? form
          : kind === 'bytes'
            ? new TextEncoder().encode('payload')
            : 'payload';
      try {
        const response = await new NodeAdapter().send({
          requestURL: 'http://example.test/upload',
          method: 'POST',
          headers: {},
          body,
        });
        expect(endSpy).toHaveBeenCalledTimes(1);
        expect(response.status).toBe(0);
        expect(response.isTransportError).toBe(true);
        expect(response.errorCause).toBe(failure);
        expect(response.requestBodySettled).toBeDefined();
        expect(await response.requestBodySettled).toBe(failure);
        expect(req.destroyed).toBe(true);
      } finally {
        requestSpy.mockRestore();
        endSpy.mockRestore();
      }
    },
  );
});

test.each(['addEventListener', 'setHeader'] as const)(
  'destroys an allocated request when %s throws during synchronous setup',
  async (failureAt) => {
    const failure = new Error(`hostile ${failureAt}`);
    let destroys = 0;
    const request = Object.assign(new EventEmitter(), {
      destroyed: false,
      setHeader: () => {
        if (failureAt === 'setHeader') {
          throw failure;
        }
      },
      end: () => {},
      destroy() {
        this.destroyed = true;
        destroys++;
        return this;
      },
    });
    const requestSpy = spyOn(http, 'request').mockReturnValue(
      request as unknown as http.ClientRequest,
    );
    const signal = {
      aborted: false,
      addEventListener: () => {
        if (failureAt === 'addEventListener') {
          throw failure;
        }
      },
      removeEventListener: () => {},
    } as unknown as AbortSignal;
    try {
      let caught: unknown;
      try {
        await new NodeAdapter().send(
          makeAdapterRequest('http://example.test', {
            body: failureAt === 'setHeader' ? 'body' : null,
            signal,
          }),
        );
      } catch (error) {
        caught = error;
      }
      // On a carrier, with the caller's own error as its cause.
      expect((caught as Error).cause).toBe(failure);
      expect(request.destroyed).toBe(true);
      expect(destroys).toBe(1);
    } finally {
      requestSpy.mockRestore();
    }
  },
);

test('a signal whose aborted read throws is refused before a request is made', async () => {
  const failure = new Error('hostile aborted');
  const requestSpy = spyOn(http, 'request');
  const signal = {
    get aborted() {
      throw failure;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as AbortSignal;
  try {
    let caught: unknown;
    try {
      await new NodeAdapter().send(
        makeAdapterRequest('http://example.test', { body: 'body', signal }),
      );
    } catch (error) {
      caught = error;
    }
    // On a carrier, with the caller's own error as its cause, and the upload's outcome.
    expect((caught as Error).cause).toBe(failure);
    expect(
      await (caught as Record<PropertyKey, Promise<unknown>>)[
        REQUEST_BODY_SETTLED_KEY
      ],
    ).toBe(caught);
    expect(requestSpy).not.toHaveBeenCalled();
  } finally {
    requestSpy.mockRestore();
  }
});

test('a response arriving after the signal aborted does not call the streamResponse factory', async () => {
  let respond: ((res: http.IncomingMessage) => void) | undefined;
  const request = Object.assign(new EventEmitter(), {
    destroyed: false,
    setHeader: () => {},
    getHeaders: () => ({}),
    end: () => {},
    destroy() {
      this.destroyed = true;
      return this;
    },
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(((
    _options: unknown,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    respond = callback;
    return request;
  }) as unknown as typeof http.request);
  const controller = new AbortController();
  let factoryCalls = 0;
  try {
    const sending = new NodeAdapter().send(
      makeAdapterRequest('http://example.test', {
        signal: controller.signal,
        streamResponse: () => {
          factoryCalls++;
          return makeMemoryWritable().stream;
        },
      }),
    );
    controller.abort();
    // A response the transport had already parsed still reaches the callback.
    respond?.(
      Object.assign(new EventEmitter(), {
        statusCode: 200,
        headers: {},
        complete: false,
      }) as unknown as http.IncomingMessage,
    );
    let caught: unknown;
    try {
      await sending;
    } catch (error) {
      caught = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((caught as Error).name).toBe('AbortError');
    expect(request.destroyed).toBe(true);
    expect(factoryCalls).toBe(0);
  } finally {
    requestSpy.mockRestore();
  }
});

test('an abort while an async streamResponse factory sets up is an abort, the body compressed or not', async () => {
  const compressed = zlib.gzipSync(Buffer.alloc(300_000, 66));
  const server = http.createServer((req, res) => {
    const isCompressed = req.url === '/gz';
    res.writeHead(200, isCompressed ? { 'content-encoding': 'gzip' } : {});
    // The rest never sent: the response is still arriving when the abort lands.
    res.write(isCompressed ? compressed.subarray(0, 4096) : Buffer.alloc(4096));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const outcomes: string[] = [];
  try {
    for (const path of ['/plain', '/gz']) {
      const controller = new AbortController();
      const factoryEntered = Promise.withResolvers<void>();
      const sending = new NodeAdapter().send(
        makeAdapterRequest(`http://127.0.0.1:${String(port)}${path}`, {
          signal: controller.signal,
          streamResponse: async () => {
            factoryEntered.resolve();
            await new Promise((resolve) => setTimeout(resolve, 50));
            return makeMemoryWritable().stream;
          },
        }),
      );
      await factoryEntered.promise;
      controller.abort();
      outcomes.push(
        await sending.then(
          (response) => `resolved ${String(response.streamErrorCode)}`,
          (error: Error) => `${error.name}: ${error.message}`,
        ),
      );
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }

  expect(outcomes[0]).toStartWith('AbortError');
  expect(outcomes[1]).toBe(outcomes[0]);
});

test('a signal that reads as aborted without dispatching abort still settles a streamed request', async () => {
  let respond: ((res: http.IncomingMessage) => void) | undefined;
  const request = Object.assign(new EventEmitter(), {
    destroyed: false,
    setHeader: () => {},
    getHeaders: () => ({}),
    end: () => {},
    destroy() {
      this.destroyed = true;
      return this;
    },
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(((
    _options: unknown,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    respond = callback;
    return request;
  }) as unknown as typeof http.request);
  let isAborted = false;
  const signal = {
    get aborted() {
      return isAborted;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as AbortSignal;
  let factoryCalls = 0;
  try {
    const sending = new NodeAdapter().send(
      makeAdapterRequest('http://example.test', {
        signal,
        streamResponse: () => {
          factoryCalls++;
          return makeMemoryWritable().stream;
        },
      }),
    );
    isAborted = true;
    respond?.(
      Object.assign(new EventEmitter(), {
        statusCode: 200,
        headers: { 'set-cookie': ['id=1'] },
        complete: false,
      }) as unknown as http.IncomingMessage,
    );
    const caught = await Promise.race([
      sending.then(
        () => 'resolved',
        (error: unknown) => error,
      ),
      new Promise((resolve) => setTimeout(() => resolve('unsettled'), 500)),
    ]);
    expect((caught as Error).name).toBe('AbortError');
    // The answer that arrived, kept as the abort listener keeps it, so the client reports
    // its status and stores its cookies.
    const tags = caught as Record<PropertyKey, unknown>;
    expect(tags[RESPONSE_STREAM_ABORT_FLAG]).toBe(true);
    expect(tags[STREAM_ABORT_STATUS_KEY]).toBe(200);
    expect(tags[STREAM_ABORT_HEADERS_KEY]).toEqual({ 'set-cookie': ['id=1'] });
    expect(request.destroyed).toBe(true);
    expect(factoryCalls).toBe(0);
  } finally {
    requestSpy.mockRestore();
  }
});

test.each([
  ['dispatched before the answer arrived', 204],
  ['dispatched before the answer arrived', 205],
  ['read as aborted without dispatching', 204],
  ['read as aborted without dispatching', 205],
] as const)(
  'a bodiless answer behind a signal %s (%d) reports no download progress',
  async (how, status) => {
    let respond: ((res: http.IncomingMessage) => void) | undefined;
    const request = Object.assign(new EventEmitter(), {
      destroyed: false,
      setHeader: () => {},
      getHeaders: () => ({}),
      end: () => {},
      destroy() {
        this.destroyed = true;
        return this;
      },
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(((
      _options: unknown,
      callback: (res: http.IncomingMessage) => void,
    ) => {
      respond = callback;
      return request;
    }) as unknown as typeof http.request);
    const controller = new AbortController();
    let isAborted = false;
    const signal =
      how === 'dispatched before the answer arrived'
        ? controller.signal
        : ({
            get aborted() {
              return isAborted;
            },
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as AbortSignal);
    const progress: number[] = [];
    const response = Object.assign(new EventEmitter(), {
      statusCode: status,
      headers: {},
      complete: false,
      destroy() {
        return this;
      },
    });
    try {
      const sending = new NodeAdapter().send(
        makeAdapterRequest('http://example.test', {
          signal,
          onDownloadProgress: (event) => {
            progress.push(event.progress);
          },
        }),
      );
      // Sent, its abort listener on, before the signal aborts.
      expect(respond).toBeDefined();
      controller.abort();
      isAborted = true;
      // The answer arrives behind the abort, as one already parsed can.
      respond?.(response as unknown as http.IncomingMessage);
      response.emit('end');
      response.emit('close');
      const caught = await Promise.race([
        sending.then(
          () => 'resolved',
          (error: unknown) => error,
        ),
        new Promise((resolve) => setTimeout(() => resolve('unsettled'), 500)),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect((caught as Error).name).toBe('AbortError');
      expect(progress).toEqual([]);
    } finally {
      requestSpy.mockRestore();
    }
  },
);

test('an answer over maxResponseBytes behind a signal read as aborted is answered as the abort', async () => {
  let respond: ((res: http.IncomingMessage) => void) | undefined;
  const request = Object.assign(new EventEmitter(), {
    destroyed: false,
    setHeader: () => {},
    getHeaders: () => ({}),
    end: () => {},
    destroy() {
      this.destroyed = true;
      return this;
    },
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(((
    _options: unknown,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    respond = callback;
    return request;
  }) as unknown as typeof http.request);
  let isAborted = false;
  // Reads as aborted, but never dispatches `abort`.
  const signal = {
    get aborted() {
      return isAborted;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as AbortSignal;
  const response = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: { 'content-length': '100' },
    complete: false,
    destroy() {
      return this;
    },
  });
  try {
    const sending = new NodeAdapter().send(
      makeAdapterRequest('http://example.test', {
        signal,
        maxResponseBytes: 10,
      }),
    );
    expect(respond).toBeDefined();
    isAborted = true;
    respond?.(response as unknown as http.IncomingMessage);
    const caught = await sending.then(
      () => 'resolved',
      (error: unknown) => error,
    );

    expect((caught as Error).name).toBe('AbortError');
    expect(
      (caught as Record<PropertyKey, unknown>)[STREAM_ABORT_STATUS_KEY],
    ).toBe(200);
  } finally {
    requestSpy.mockRestore();
  }
});

test('a stream failure whose settle throws still fails the request and fires the factory signal', async () => {
  let respond: ((res: http.IncomingMessage) => void) | undefined;
  const request = Object.assign(new EventEmitter(), {
    destroyed: false,
    setHeader: () => {},
    // Read when the failure is settled, to report the headers sent.
    getHeaders: () => {
      throw new Error('headers unreadable');
    },
    end: () => {},
    destroy() {
      this.destroyed = true;
      return this;
    },
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(((
    _options: unknown,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    respond = callback;
    return request;
  }) as unknown as typeof http.request);
  let didFireSignal = false;
  let settledCalls = 0;
  const response = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {},
    complete: false,
    destroy() {
      return this;
    },
  });
  try {
    const adapterRequest = makeAdapterRequest('http://example.test', {
      streamResponse: async (_info, context) => {
        context.signal.addEventListener('abort', () => {
          didFireSignal = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        return makeMemoryWritable().stream;
      },
    });
    // The throw took the stream failure's place and settled the request, so the client is
    // told: a cleanup cancel after it stands in for neither.
    listenForStreamFailureSettled(adapterRequest, () => {
      settledCalls++;
    });
    const sending = new NodeAdapter().send(adapterRequest);
    respond?.(response as unknown as http.IncomingMessage);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The response fails while the factory is still opening its sink.
    expect(() => {
      response.emit('error', new Error('socket reset'));
    }).not.toThrow();

    let caught: unknown;
    try {
      await sending;
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).message).toBe('headers unreadable');
    // Not retried, as the stream failure it took the place of was not.
    expect(
      (caught as Record<PropertyKey, unknown>)[
        NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
      ],
    ).toBe(true);
    expect(didFireSignal).toBe(true);
    expect(settledCalls).toBe(1);
  } finally {
    requestSpy.mockRestore();
  }
});

test('a streamed download whose answer cannot be settled reports no 100% progress and is not retried', async () => {
  let respond: ((res: http.IncomingMessage) => void) | undefined;
  const request = Object.assign(new EventEmitter(), {
    destroyed: false,
    setHeader: () => {},
    // Read when the delivered download is answered, to report the headers sent.
    getHeaders: () => {
      throw new Error('headers unreadable');
    },
    end: () => {},
    destroy() {
      this.destroyed = true;
      return this;
    },
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(((
    _options: unknown,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    respond = callback;
    return request;
  }) as unknown as typeof http.request);
  const progress: number[] = [];
  const response = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {},
    complete: false,
    pause() {
      return this;
    },
    resume() {
      return this;
    },
    destroy() {
      return this;
    },
  });
  try {
    const sending = new NodeAdapter().send(
      makeAdapterRequest('http://example.test', {
        onDownloadProgress: (event) => {
          progress.push(event.progress);
        },
        streamResponse: () => makeMemoryWritable().stream,
      }),
    );
    respond?.(response as unknown as http.IncomingMessage);
    await new Promise((resolve) => setTimeout(resolve, 10));
    response.emit('data', Buffer.from('body'));
    response.emit('end');

    let caught: unknown;
    try {
      await sending;
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).message).toBe('headers unreadable');
    // The factory was called and its sink holds the body: a retry would call it again.
    expect(
      (caught as Record<PropertyKey, unknown>)[
        NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
      ],
    ).toBe(true);
    expect(progress).not.toContain(1);
  } finally {
    requestSpy.mockRestore();
  }
});

test('a stream failure whose teardown throws still settles as that failure', async () => {
  let respond: ((res: http.IncomingMessage) => void) | undefined;
  let isTornDown = false;
  const request = Object.assign(new EventEmitter(), {
    setHeader: () => {},
    getHeaders: () => ({}),
    end: () => {},
    destroy() {
      return this;
    },
  });
  // Read when the response is torn down, and refused then.
  Object.defineProperty(request, 'destroyed', {
    get() {
      if (isTornDown) {
        throw new Error('teardown refused');
      }
      return false;
    },
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(((
    _options: unknown,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    respond = callback;
    return request;
  }) as unknown as typeof http.request);
  const reports: unknown[] = [];
  const onError = (event: Event): void => {
    reports.push((event as ErrorEvent).error);
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);
  try {
    const sending = new NodeAdapter().send(
      makeAdapterRequest('http://example.test', {
        streamResponse: () => {
          isTornDown = true;
          throw new Error('cannot open sink');
        },
      }),
    );
    respond?.(
      Object.assign(new EventEmitter(), {
        statusCode: 200,
        headers: {},
        complete: false,
        destroy() {
          return this;
        },
      }) as unknown as http.IncomingMessage,
    );

    let caught: unknown;
    try {
      await sending;
    } catch (error) {
      caught = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The factory's own failure, not the teardown's.
    expect(errorText(caught)).toContain('cannot open sink');
    expect(errorText(caught)).not.toContain('teardown refused');
  } finally {
    globalThis.removeEventListener('error', onError);
    isTornDown = false;
    requestSpy.mockRestore();
  }
});

test('a 205 that carries bytes is answered bodiless, its bytes neither measured nor reported', async () => {
  // Node's parser reads a 205's bytes as a body, as it reads none for a 204 or 304.
  const server = http.createServer((_req, res) => {
    res.writeHead(205, { 'content-length': '2000' });
    res.end('x'.repeat(2000));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const loaded: number[] = [];
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${port}/`,
      method: 'GET',
      headers: {},
      maxResponseBytes: 1000,
      onDownloadProgress: (event) => {
        loaded.push(event.loaded);
      },
    });

    expect(response.status).toBe(205);
    expect(response.streamErrorCode).toBeUndefined();
    expect(response.isStreamError).not.toBe(true);
    expect(response.body).toBeNull();
    expect(loaded.every((bytes) => bytes === 0)).toBe(true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a 205 whose bytes pass the limit is answered at once, and its connection let go as they do', async () => {
  // Its headers and more bytes than the limit, then held open: drained to its end, the
  // answer would wait as long as the server sends, and read on behind it, the connection
  // would be held to the next five-second window.
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const server = http.createServer((req, res) => {
    req.socket.on('close', () => {
      resolveClosed();
    });
    res.writeHead(205, { 'transfer-encoding': 'chunked' });
    res.write('x'.repeat(2000));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const loaded: number[] = [];
    // Held to the next window, the connection would close after this timer: it is set
    // before the window's own, and timers run in the order they come due.
    const nextWindow = raceSentinel(5_000, 'next window');
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${port}/`,
      method: 'GET',
      headers: {},
      maxResponseBytes: 1000,
      onDownloadProgress: (event) => {
        loaded.push(event.loaded);
      },
    });

    expect(response.status).toBe(205);
    expect(response.isStreamError).not.toBe(true);
    expect(response.body).toBeNull();
    expect(loaded.every((bytes) => bytes === 0)).toBe(true);
    expect(await Promise.race([closed, nextWindow])).not.toBe('next window');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 15_000);

for (const ending of [
  'declares more than the limit',
  'declares a body within the limit that never arrives',
  'loses its connection',
] as const) {
  test(`a 205 that ${ending} is answered bodiless, not waited on or failed`, async () => {
    const server = http.createServer((_req, res) => {
      if (ending !== 'loses its connection') {
        // Its headers alone, then held open: answered from them, as it is whole.
        res.writeHead(205, {
          'content-length': String(
            ending === 'declares more than the limit' ? 100 * 1024 * 1024 : 10,
          ),
        });
        res.flushHeaders();
        return;
      }
      res.writeHead(205, { 'transfer-encoding': 'chunked' });
      res.write('x'.repeat(10), () => {
        res.socket?.destroy();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const response = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/`,
        method: 'GET',
        headers: {},
        maxResponseBytes: 1000,
      });

      expect(response.status).toBe(205);
      expect(response.isStreamError).not.toBe(true);
      expect(response.streamErrorCode).toBeUndefined();
      expect(response.body).toBeNull();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}

for (const [method, status, length] of [
  ['HEAD', 200, 100 * 1024 * 1024],
  ['GET', 204, 100 * 1024 * 1024],
  ['GET', 304, 100 * 1024 * 1024],
  ['HEAD', 205, 100 * 1024 * 1024],
  ['GET', 205, 0],
] as const) {
  test(`a ${method} answered ${status} with a Content-Length of ${length} keeps its connection`, async () => {
    // Node's parser reads no bytes for it, so it ends on its own: nothing to cut short.
    let connections = 0;
    const server = http.createServer((_req, res) => {
      res.writeHead(status, { 'content-length': String(length) });
      res.end();
    });
    server.on('connection', () => {
      connections++;
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const adapter = new NodeAdapter();
      for (let index = 0; index < 2; index++) {
        const response = await adapter.send({
          requestURL: `http://127.0.0.1:${port}/`,
          method,
          headers: {},
          maxResponseBytes: 1000,
        });

        expect(response.status).toBe(status);
        expect(response.isStreamError).not.toBe(true);
      }

      expect(connections).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}

test('a factory decline whose teardown throws still answers as the decline', async () => {
  let respond: ((res: http.IncomingMessage) => void) | undefined;
  let isTornDown = false;
  const request = Object.assign(new EventEmitter(), {
    setHeader: () => {},
    getHeaders: () => ({}),
    end: () => {},
    destroy() {
      return this;
    },
  });
  // Read when the response is torn down, and refused then.
  Object.defineProperty(request, 'destroyed', {
    get() {
      if (isTornDown) {
        throw new Error('teardown refused');
      }
      return false;
    },
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(((
    _options: unknown,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    respond = callback;
    return request;
  }) as unknown as typeof http.request);
  const onError = (event: Event): void => {
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);
  try {
    const sending = new NodeAdapter().send(
      makeAdapterRequest('http://example.test', {
        streamResponse: () => {
          isTornDown = true;
          return { cancel: true, reason: 'not_needed' };
        },
      }),
    );
    respond?.(
      Object.assign(new EventEmitter(), {
        statusCode: 200,
        headers: {},
        complete: false,
        destroy() {
          return this;
        },
      }) as unknown as http.IncomingMessage,
    );

    let caught: unknown;
    try {
      await sending;
    } catch (error) {
      caught = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The decline's cancel, not the teardown's failure.
    expect((caught as Error).name).toBe('AbortError');
    expect(errorText(caught)).not.toContain('teardown refused');
  } finally {
    globalThis.removeEventListener('error', onError);
    isTornDown = false;
    requestSpy.mockRestore();
  }
});

test('a cancel whose teardown cannot read the request state still settles as the cancel', async () => {
  // The abort listener tears the request down before it rejects. It runs from an
  // `AbortSignal` event, where a throw out of that teardown would be an uncaught exception
  // and the request would never settle.
  let isTornDown = false;
  const request = Object.assign(new EventEmitter(), {
    setHeader: () => {},
    getHeaders: () => ({}),
    end: () => {},
    destroy() {
      return this;
    },
  });
  Object.defineProperty(request, 'destroyed', {
    get() {
      if (isTornDown) {
        throw new Error('teardown refused');
      }
      return false;
    },
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(
    ((_options: unknown) => request) as unknown as typeof http.request,
  );
  const reports: unknown[] = [];
  const onError = (event: Event): void => {
    reports.push((event as ErrorEvent).error);
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);
  try {
    const controller = new AbortController();
    const sending = new NodeAdapter().send(
      makeAdapterRequest('http://example.test', { signal: controller.signal }),
    );
    isTornDown = true;
    controller.abort();

    const outcome = await Promise.race([
      sending.then(
        () => 'resolved',
        (error: unknown) => error,
      ),
      new Promise<'hung'>((resolve) =>
        setTimeout(() => resolve('hung'), 1_000),
      ),
    ]);

    expect((outcome as Error).name).toBe('AbortError');
    expect(reports).toHaveLength(0);
  } finally {
    globalThis.removeEventListener('error', onError);
    isTornDown = false;
    requestSpy.mockRestore();
  }
});

test('a signal that reads as aborted without dispatching abort during stream setup settles it', async () => {
  const outcomes: Record<string, unknown> = {};
  for (const when of [
    'before the factory',
    'in a sync factory',
    'in an async factory',
  ] as const) {
    let respond: ((res: http.IncomingMessage) => void) | undefined;
    const request = Object.assign(new EventEmitter(), {
      destroyed: false,
      setHeader: () => {},
      getHeaders: () => ({}),
      end: () => {},
      destroy() {
        this.destroyed = true;
        return this;
      },
    });
    const requestSpy = spyOn(http, 'request').mockImplementation(((
      _options: unknown,
      callback: (res: http.IncomingMessage) => void,
    ) => {
      respond = callback;
      return request;
    }) as unknown as typeof http.request);
    let isAborted = false;
    const signal = {
      get aborted() {
        return isAborted;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as AbortSignal;
    let factoryCalls = 0;
    const sink = makeMemoryWritable().stream;
    try {
      const sending = new NodeAdapter().send(
        makeAdapterRequest('http://example.test', {
          signal,
          streamResponse:
            when === 'in an async factory'
              ? async () => {
                  factoryCalls++;
                  await new Promise((resolve) => setTimeout(resolve, 10));
                  isAborted = true;
                  return sink;
                }
              : () => {
                  factoryCalls++;
                  isAborted = true;
                  return sink;
                },
        }),
      );
      // Flipped by a microtask the response's status read queues: after the response
      // callback's own check, before the factory would be called.
      respond?.(
        Object.assign(new EventEmitter(), {
          get statusCode() {
            if (when === 'before the factory') {
              queueMicrotask(() => {
                isAborted = true;
              });
            }
            return 200;
          },
          headers: { 'set-cookie': ['id=1'] },
          complete: false,
        }) as unknown as http.IncomingMessage,
      );
      const caught = await Promise.race([
        sending.then(
          () => 'resolved',
          (error: unknown) => error,
        ),
        new Promise((resolve) => setTimeout(() => resolve('unsettled'), 300)),
      ]);
      outcomes[when] = {
        name: (caught as Error).name,
        factoryCalls,
        isRequestDestroyed: request.destroyed,
        isSinkDestroyed: sink.destroyed,
      };
      if (when === 'before the factory') {
        const tags = caught as Record<PropertyKey, unknown>;
        expect(tags[RESPONSE_STREAM_ABORT_FLAG]).toBe(true);
        expect(tags[STREAM_ABORT_STATUS_KEY]).toBe(200);
        expect(tags[STREAM_ABORT_HEADERS_KEY]).toEqual({
          'set-cookie': ['id=1'],
        });
      }
    } finally {
      requestSpy.mockRestore();
    }
  }

  expect(outcomes).toEqual({
    'before the factory': {
      name: 'AbortError',
      factoryCalls: 0,
      isRequestDestroyed: true,
      isSinkDestroyed: false,
    },
    'in a sync factory': {
      name: 'AbortError',
      factoryCalls: 1,
      isRequestDestroyed: true,
      isSinkDestroyed: true,
    },
    'in an async factory': {
      name: 'AbortError',
      factoryCalls: 1,
      isRequestDestroyed: true,
      isSinkDestroyed: true,
    },
  });
});

test('an aborted compressed download lets go of a sink whose destroy says nothing', async () => {
  // The abort releases the decoded body, and a destroyed one delivers nothing more - not
  // even the `'close'` a destroyed raw response still emits - so left to those events,
  // the pipe into the sink would never settle or take its listeners off. A hand-written
  // sink whose `destroy()` emits no `'close'` of its own would keep this request's
  // `'drain'`, `'error'` and `'close'` listeners for good, one set per aborted download.
  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-encoding': 'gzip',
    });

    // Some of the body, flushed, and then the connection held open.
    const gzip = zlib.createGzip();
    gzip.pipe(res);
    gzip.write(Buffer.alloc(1024, 1));
    gzip.flush();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address() as { port: number };
  const controller = new AbortController();
  const sink = Object.assign(new EventEmitter(), {
    write: (_chunk: unknown, callback?: (error?: Error | null) => void) => {
      callback?.();
      controller.abort();
      return true;
    },
    end: (callback?: () => void) => {
      callback?.();
    },
    destroy: () => undefined,
  });

  try {
    const outcome = await new NodeAdapter()
      .send({
        requestURL: `http://127.0.0.1:${String(port)}/`,
        method: 'GET',
        headers: {},
        signal: controller.signal,
        streamResponse: () => sink as unknown as WritableLike,
      })
      .then(
        () => 'resolved',
        (error: unknown) => (error as Error).name,
      );

    expect(outcome).toBe('AbortError');

    await new Promise((resolve) => setTimeout(resolve, 50));

    // What an uncompressed download leaves: the bounded late-error absorber, nothing of
    // this request's own.
    expect(sink.listenerCount('drain')).toBe(0);
    expect(sink.listenerCount('error')).toBe(1);
    expect(sink.listenerCount('close')).toBe(1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('an early-ack upload of a large File part goes out in full while the server reads on', async () => {
  // Node and Bun stop emitting `'drain'` on a request whose response has ended while the
  // upload has not, though each write's callback still runs. A writer waiting for both -
  // and every `File` chunk is larger than the request's high-water mark - would wait for
  // good on the first one written after the `200` had been read. Five seconds later the
  // stall watchdog would cut the body short - "stalled after the response arrived", on
  // the host's `'error'` channel - with the server still reading it.
  const fileSize = 16 * 1024 * 1024;
  let receivedBody:
    Promise<{ body: Buffer; contentLength: string }> | undefined;

  const server = http.createServer((req, res) => {
    // Answered at once, in full - the client reads a complete response - then read on, a
    // little slowly, so that response has ended on the client while the upload is still
    // going. `res.end()` waits for the body: Bun's server stops delivering a request body
    // whose response has ended.
    res.writeHead(200, { 'content-length': '2' });
    res.write('ok');

    receivedBody = new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];

      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        req.pause();
        setTimeout(() => req.resume(), 2);
      });
      req.on('end', () => {
        res.end();
        resolve({
          body: Buffer.concat(chunks),
          contentLength: req.headers['content-length'] ?? '',
        });
      });
      req.on('error', reject);
    });
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as { port: number };
  const reports: ErrorEvent[] = [];
  const onError = (event: Event): void => {
    reports.push(event as ErrorEvent);
    event.preventDefault();
  };

  globalThis.addEventListener('error', onError);

  try {
    const fd = new FormData();
    fd.append(
      'file',
      new File([new Uint8Array(fileSize).fill(0x61)], 'big.bin'),
    );

    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${port}/upload`,
      method: 'POST',
      headers: {},
      body: fd,
    });

    expect(response.status).toBe(200);

    const outcome = await Promise.race([
      response.requestBodySettled,
      new Promise((resolve) => setTimeout(() => resolve('hung'), 8_000)),
    ]);

    expect(outcome).toBeUndefined();
    expect(reports.length).toBe(0);

    const { body, contentLength } = await (receivedBody as Promise<{
      body: Buffer;
      contentLength: string;
    }>);

    expect(body.length).toBe(Number(contentLength));
    expect(body.length).toBeGreaterThan(fileSize);
    expect(
      /--[^\r\n]+--\r\n$/.test(body.subarray(-100).toString('latin1')),
    ).toBe(true);
  } finally {
    globalThis.removeEventListener('error', onError);
    server.close();
  }
}, 20000);

test('a FormData part whose getter throws in the sizing pass is refused as non-retryable', async () => {
  // The sizing pass reads the caller's `name`, `type` and `size` before any byte is
  // written, and is guarded as the part's `stream()` reads are: unguarded, a throw there
  // would reach the adapter untagged and settle as `status: 0` with `isTransportError`, so an
  // idempotent `PUT` would be retried to fail the same way each time. Called on the
  // adapter directly: `HTTPClient` copies a `FormData` before sending it, and Bun's
  // `append` turns a `File` subclass into a plain `File`, which would leave nothing here
  // to throw.
  const failure = new Error('type getter failed');

  class ThrowingTypeFile extends File {
    public override get type(): string {
      throw failure;
    }
  }

  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    req.resume();
    req.on('end', () => res.end('ok'));
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as { port: number };

  try {
    const fd = new FormData();
    const part = new ThrowingTypeFile([new Uint8Array(4)], 'part.bin');

    // Yielded as it is, for the same reason (see `scriptFormEntries`).
    scriptFormEntries(fd, function* (): Generator<
      [string, FormDataEntryValue]
    > {
      yield ['file', part];
    });

    let outcome: unknown;

    try {
      const response = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/doc`,
        method: 'PUT',
        headers: {},
        body: fd,
      });

      outcome = response;
    } catch (error) {
      outcome = error;
    }

    expect(outcome).toBeInstanceOf(Error);

    const error = outcome as Error & Record<string, unknown>;

    expect(error[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(error.message).toBe('Request body source could not be read');
    expect(error.cause).toBe(failure);
    expect(requests).toBe(0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the socket gets its full grace after a source read that ends just before a watchdog tick', async () => {
  // Were the watchdog's window to run from its last tick, not from when the writer turned
  // to the socket, a source read that ended a moment before the tick would leave the
  // chunk it produced only that moment to be accepted, and the upload would be destroyed
  // as stalled with the socket given a fraction of its five seconds.
  const SOURCE_DELAY_MS = 4_700;
  const SOCKET_DELAY_MS = 1_000;
  let fileChunks = 0;

  const req = new MockClientRequest((data, callback) => {
    // The chunk the slow read produced - the part's second - accepted a second after it
    // was written, past the tick that falls 300 ms into its wait.
    if (data instanceof Uint8Array && ++fileChunks === 2) {
      setTimeout(() => callback?.(null), SOCKET_DELAY_MS);

      return false;
    }

    callback?.(null);

    return true;
  });
  const res = new MockIncomingMessage(200, { 'content-type': 'text/plain' });

  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;

      // Answered at once, in full: the watchdog is armed as the response closes.
      setTimeout(() => {
        cb?.(res as unknown as http.IncomingMessage);
        queueMicrotask(() => {
          res.emit('data', Buffer.from('ok'));
          res.emit('end');
          res.emit('close');
        });
      }, 10);

      return req as unknown as http.ClientRequest;
    },
  );

  // One chunk at once, then one after a read that ends just before the first tick.
  const streamSpy = spyOn(Blob.prototype, 'stream').mockImplementation(
    function (this: Blob) {
      let step = 0;

      return new ReadableStream<Uint8Array<ArrayBuffer>>(
        {
          async pull(controller) {
            step++;

            if (step === 1) {
              controller.enqueue(new Uint8Array(4));
            } else if (step === 2) {
              await new Promise((resolve) =>
                setTimeout(resolve, SOURCE_DELAY_MS),
              );
              controller.enqueue(new Uint8Array(4));
            } else {
              controller.close();
            }
          },
        },
        { highWaterMark: 0 },
      );
    },
  );

  try {
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(8)]), 'slow.bin');

    const response = await new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'POST',
      headers: {},
      body: fd,
    });

    expect(response.status).toBe(200);

    const outcome = await Promise.race([
      response.requestBodySettled,
      new Promise((resolve) => setTimeout(() => resolve('hung'), 9_000)),
    ]);

    expect(outcome).toBeUndefined();
    expect(req.destroyed).toBe(false);
    expect(req.ended).toBe(true);
  } finally {
    streamSpy.mockRestore();
    requestSpy.mockRestore();
  }
}, 20000);

for (const [label, contentEncoding] of [
  ['a decode failure', 'gzip'],
  ['a coding chain refused as too long', 'gzip, gzip, gzip, gzip, gzip, gzip'],
] as const) {
  test(`${label} during an early-ack upload is not reported as an upload failure`, async () => {
    // The decoded body destroys its response when the body fails to decode, or when its
    // coding chain is refused, and with the response still arriving that takes the
    // socket - and the upload still running on it - down too. Not recognised as this
    // adapter's own, the writer's failure would then reach the host's `'error'` channel
    // as a late upload failure, for a connection this adapter had torn down itself.
    const server = http.createServer((req, res) => {
      req.on('data', () => {
        req.pause();
        setTimeout(() => req.resume(), 5);
      });
      req.on('error', () => {});
      // Labelled gzip, sent plain, and large enough that the raw response has not finished
      // arriving when the first chunk fails to decode.
      res.writeHead(503, {
        'content-encoding': contentEncoding,
        'content-type': 'text/plain',
      });
      res.end('z'.repeat(4 * 1024 * 1024));
    });

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };
    const reports: ErrorEvent[] = [];
    const onError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onError);

    try {
      const response = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'PUT',
        headers: {},
        body: 'x'.repeat(8 * 1024 * 1024),
      });

      expect(response.status).toBe(503);
      expect(response.isStreamError).toBe(true);

      const outcome = await Promise.race([
        response.requestBodySettled,
        new Promise((resolve) => setTimeout(() => resolve('hung'), 4_000)),
      ]);

      expect(outcome).not.toBe('hung');
      // Anything late has had its turn.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(reports.length).toBe(0);
    } finally {
      globalThis.removeEventListener('error', onError);
      server.closeAllConnections();
      server.close();
    }
  }, 10000);
}

test('a decode failure on a body that arrived whole while a stream factory sets up is not reported as an upload failure', async () => {
  // The body arrives in full and then fails to decode, with an async factory still
  // opening its sink. The setup failure that follows destroys the request - which cuts
  // the upload still running on a connection that was otherwise fine - so that upload
  // failure is this adapter's own teardown and is not reported to the host.
  const server = http.createServer((req, res) => {
    req.on('data', () => {
      req.pause();
      setTimeout(() => req.resume(), 10);
    });
    req.on('error', () => {});
    res.writeHead(200, { 'content-encoding': 'gzip' });
    res.end('not gzip at all');
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as { port: number };
  const reports: ErrorEvent[] = [];
  const onError = (event: Event): void => {
    reports.push(event as ErrorEvent);
    event.preventDefault();
  };

  globalThis.addEventListener('error', onError);

  try {
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${port}/upload`,
      method: 'PUT',
      headers: {},
      body: 'x'.repeat(8 * 1024 * 1024),
      streamResponse: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));

        return new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        });
      },
    });

    expect(response.status).toBe(200);
    expect(response.isStreamError).toBe(true);

    const outcome = await Promise.race([
      response.requestBodySettled,
      new Promise((resolve) => setTimeout(() => resolve('hung'), 4_000)),
    ]);

    expect(outcome).not.toBe('hung');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reports.length).toBe(0);
  } finally {
    globalThis.removeEventListener('error', onError);
    server.closeAllConnections();
    server.close();
  }
}, 10000);

test('a reset while a stream factory sets up is reported as an upload failure, as it is for a buffered body', async () => {
  // A socket reset with the upload still running is the network's failure, and a reset
  // on a buffered body puts it on the host's `'error'` channel. The same reset while an
  // async factory is still opening its sink must not be handled as this adapter's own
  // teardown and say nothing.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write('partial');
    // Read a little and then stop, so the upload is still going when the socket goes.
    req.once('data', () => {
      req.pause();
      setTimeout(() => req.socket.destroy(), 20);
    });
    req.on('error', () => {});
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as { port: number };
  const reports: ErrorEvent[] = [];
  const onError = (event: Event): void => {
    reports.push(event as ErrorEvent);
    event.preventDefault();
  };

  globalThis.addEventListener('error', onError);

  try {
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${port}/upload`,
      method: 'PUT',
      headers: {},
      body: 'x'.repeat(8 * 1024 * 1024),
      streamResponse: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));

        return new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        });
      },
    });

    expect(response.status).toBe(200);
    expect(response.isStreamError).toBe(true);

    const outcome = await Promise.race([
      response.requestBodySettled,
      new Promise((resolve) => setTimeout(() => resolve('hung'), 4_000)),
    ]);

    expect(outcome).toBeInstanceOf(Error);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(reports.length).toBe(1);
  } finally {
    globalThis.removeEventListener('error', onError);
    server.closeAllConnections();
    server.close();
  }
}, 10000);

test('an abort after the body arrived takes the pipe off a sink whose end never calls back', async () => {
  // A hand-written sink whose `end` has not called back, and whose `destroy()` emits no
  // `'close'`: the abort destroys it and answers the request, but a pipe that waited for
  // that `'close'` to settle would leave its listeners on the sink and the response task
  // pending for as long as the sink lived.
  const server = http.createServer((_req, res) => {
    res.end('the whole body');
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as { port: number };
  const controller = new AbortController();
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const listenerCount = (event: string): number =>
    listeners.get(event)?.size ?? 0;
  const sink = {
    write(_chunk: unknown, callback?: (error?: Error | null) => void): boolean {
      callback?.(null);

      return true;
    },
    end(): void {
      // Never calls back; the caller gives up once the body is in.
      setTimeout(() => controller.abort(), 10);
    },
    destroy(): void {},
    on(event: string, listener: (...args: unknown[]) => void): unknown {
      let set = listeners.get(event);

      if (set === undefined) {
        set = new Set();
        listeners.set(event, set);
      }

      set.add(listener);

      return sink;
    },
    off(event: string, listener: (...args: unknown[]) => void): unknown {
      listeners.get(event)?.delete(listener);

      return sink;
    },
  };

  try {
    let outcome: unknown;

    try {
      outcome = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/download`,
        method: 'GET',
        headers: {},
        signal: controller.signal,
        streamResponse: () => sink as unknown as WritableLike,
      });
    } catch (error) {
      outcome = error;
    }

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).name).toBe('AbortError');

    await new Promise((resolve) => setTimeout(resolve, 20));

    // Only the late-error absorber is left, which takes itself off on its own deadline.
    expect(listenerCount('drain')).toBe(0);
    expect(listenerCount('error')).toBeLessThanOrEqual(1);
    expect(listenerCount('close')).toBeLessThanOrEqual(1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('an upload a 205 answers early goes out in full while the server reads on', async () => {
  // Each write is acknowledged only after the 205 has arrived, so the upload is still going
  // out when it does, however much a real socket's buffers would have taken.
  const uploadSize = 4 * 1024 * 1024;
  const parked: Array<() => void> = [];
  let writtenBytes = 0;
  const req = new MockClientRequest((data, callback) => {
    writtenBytes += data.length;
    parked.push(() => callback?.(null));
    return true;
  });
  const res = new MockIncomingMessage(205, { 'content-length': '13' });
  // The upload's writes acknowledged one at a time, then the 205's end once it is all out.
  const readOn = (): void => {
    const acknowledge = parked.shift();

    if (acknowledge !== undefined) {
      acknowledge();
    } else if (req.ended) {
      res.emit('end');
      return;
    }

    setImmediate(readOn);
  };
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(res as unknown as http.IncomingMessage);
        res.emit('data', Buffer.from('Reset Content'));
        setImmediate(readOn);
      });
      return req as unknown as http.ClientRequest;
    },
  );

  try {
    const response = await new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'PUT',
      headers: {},
      body: new Uint8Array(uploadSize).fill(0x61),
    });

    expect(response.status).toBe(205);
    expect(response.body).toBeNull();
    expect(await response.requestBodySettled).toBeUndefined();
    expect(writtenBytes).toBe(uploadSize);
    expect(req.ended).toBe(true);
    expect(req.destroyed).toBe(false);
  } finally {
    requestSpy.mockRestore();
  }
});

test('a 205 with no length that answers an upload still going out is answered at once', async () => {
  // Answered at once and never ended, the upload never read: answered as its headers
  // arrive, as `fetch` answers it, rather than read until the connection closes.
  const server = http.createServer((_req, res) => {
    res.writeHead(205);
    res.flushHeaders();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const controller = new AbortController();
  try {
    const { port } = server.address() as AddressInfo;
    const outcome = await new NodeAdapter()
      .send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'PUT',
        headers: {},
        body: new Uint8Array(32 * 1024 * 1024),
        signal: controller.signal,
      })
      .then(
        (response) => [response.status, response.body] as const,
        (error: unknown) => (error as Error).name,
      );

    expect(outcome).toEqual([205, null]);
  } finally {
    controller.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/**
 * A raw HTTP/1.1 server answering each request with `response` as its head arrives, and
 * reading its body at `delayMS` a chunk. Raw, so a `205` carries the bytes it is given.
 */
async function listenRaw205(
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
  const sockets = new Set<net.Socket>();
  // Those whose response head has been written, which `writeToAll` alone writes to.
  const answered = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections++;
    sockets.add(socket);
    // The head being read, or `undefined` while a body's bytes are.
    let head: string | undefined = '';
    let bodyLeft = 0;
    socket.on('error', () => {});
    socket.on('close', () => {
      closedSockets++;
      sockets.delete(socket);
      answered.delete(socket);
    });
    socket.on('data', (chunk: Buffer) => {
      let rest = chunk;
      if (head !== undefined) {
        head += chunk.toString('latin1');
        const end = head.indexOf('\r\n\r\n');
        if (end === -1) {
          return;
        }
        const length = /content-length: *(\d+)/i.exec(head.slice(0, end));
        bodyLeft = length === null ? 0 : Number(length[1]);
        rest = Buffer.from(head.slice(end + 4), 'latin1');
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
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test.each([
  [
    'Connection: close',
    'HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\nContent-Length: 4\r\n\r\nnope',
  ],
  [
    'HTTP/1.0',
    'HTTP/1.0 413 Payload Too Large\r\nContent-Length: 4\r\n\r\nnope',
  ],
])(
  'an upload an early answer with %s closes is not reported to the host',
  async (_kind, answer) => {
    // The server answers and goes on reading slowly, as nginx's lingering close does; the
    // runtime closes the connection the answer says it will not keep, and the upload stops
    // there.
    const raw = await listenRaw205(answer, 2);
    const reports: unknown[] = [];
    const onError = (event: Event): void => {
      reports.push(event);
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);
    try {
      const response = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${raw.port}/upload`,
        method: 'PUT',
        headers: {},
        body: new Uint8Array(32 * 1024 * 1024).fill(0x61),
      });

      expect(response.status).toBe(413);
      expect(await response.requestBodySettled).toBeInstanceOf(Error);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(reports).toEqual([]);
    } finally {
      globalThis.removeEventListener('error', onError);
      await raw.close();
    }
  },
  30_000,
);

test('an upload an early answer with no length of its own ends is not reported to the host', async () => {
  // No `Content-Length`, no `Transfer-Encoding`, no `Connection` header: the body ends
  // only as the server closes, and the upload with it.
  const sockets: Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    let isAnswered = false;
    socket.on('error', () => {});
    socket.on('data', (data) => {
      if (!isAnswered && data.toString('latin1').includes('\r\n\r\n')) {
        isAnswered = true;
        socket.pause();
        socket.end('HTTP/1.1 413 Payload Too Large\r\n\r\nnope');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const reports: unknown[] = [];
  const onError = (event: Event): void => {
    reports.push(event);
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);
  try {
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${String(port)}/upload`,
      method: 'POST',
      headers: {},
      body: new Uint8Array(16 * 1024 * 1024),
    });

    expect(response.status).toBe(413);
    expect(Buffer.from(response.body ?? []).toString()).toBe('nope');
    expect(await response.requestBodySettled).toBeInstanceOf(Error);

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reports).toEqual([]);
  } finally {
    globalThis.removeEventListener('error', onError);
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);

test('a whole compressed answer with Connection: close that arrives mid-upload keeps its body', async () => {
  // The server answers in full and stops reading: the answer's raw stream closes while the
  // upload is still in flight and the decoder is still at work on its bytes.
  const plain = Buffer.alloc(8 * 1024 * 1024, 'abcdefgh');
  const compressed = zlib.gzipSync(plain);
  const sockets: Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    let isAnswered = false;
    socket.on('error', () => {});
    socket.on('data', (data) => {
      if (!isAnswered && data.toString('latin1').includes('\r\n\r\n')) {
        isAnswered = true;
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${String(compressed.length)}\r\nConnection: close\r\n\r\n`,
        );
        socket.write(compressed);
        socket.pause();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${String(port)}/upload`,
      method: 'POST',
      headers: {},
      body: new Uint8Array(32 * 1024 * 1024),
    });

    expect(response.isStreamError).toBeUndefined();
    expect(response.status).toBe(200);
    expect(response.body?.length).toBe(plain.length);
    expect(await response.requestBodySettled).toBeInstanceOf(Error);
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);

test.each([
  ['arrives whole', 0, false],
  ['is cut short of its Content-Length', 100, true],
])(
  'a gzip body followed by zero-byte padding that %s ends with the response, not with the gzip stream',
  async (_kind, missing, isStreamError) => {
    // Gunzip reads a zero byte after its stream as padding and ends there, before the
    // response has: the body is whole only once the response is. The server holds the
    // connection open until the client's gunzip has ended, then closes it - short of the
    // Content-Length, or not.
    const padded = Buffer.concat([
      zlib.gzipSync(Buffer.from('ok')),
      Buffer.alloc(16, 0),
    ]);
    let markGunzipEnded = (): void => {};
    const gunzipEnded = new Promise<void>((resolve) => {
      markGunzipEnded = resolve;
    });
    const realCreateGunzip = zlib.createGunzip;
    const createGunzip = spyOn(zlib, 'createGunzip').mockImplementation(
      (options) => {
        const gunzip = realCreateGunzip(options);
        gunzip.once('end', markGunzipEnded);
        return gunzip;
      },
    );
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${String(padded.length + missing)}\r\nConnection: close\r\n\r\n`,
        );
        socket.write(padded);
        void gunzipEnded.then(() => socket.end());
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    try {
      const response = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${String(port)}/padded`,
        method: 'GET',
        headers: {},
      });

      expect(createGunzip).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(200);
      expect(response.isStreamError === true).toBe(isStreamError);
      if (!isStreamError) {
        expect(Buffer.from(response.body ?? []).toString()).toBe('ok');
      }
    } finally {
      createGunzip.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  30_000,
);

test('a stacked body whose inner gzip ends on zero-byte padding is a stream error when its outer deflate stage is cut short', async () => {
  // `gzip, deflate`: deflate is undone first, then gzip. The inner gzip ends on its
  // padding, then the response ends with the outer deflate stream's checksum cut short:
  // the body is whole only once every stage has ended.
  const deflated = zlib.deflateSync(
    Buffer.concat([zlib.gzipSync(Buffer.from('ok')), Buffer.alloc(16, 0)]),
  );
  const truncated = deflated.subarray(0, deflated.length - 2);
  let markGunzipEnded = (): void => {};
  const gunzipEnded = new Promise<void>((resolve) => {
    markGunzipEnded = resolve;
  });
  const realCreateGunzip = zlib.createGunzip;
  const createGunzip = spyOn(zlib, 'createGunzip').mockImplementation(
    (options) => {
      const gunzip = realCreateGunzip(options);
      gunzip.once('end', markGunzipEnded);
      return gunzip;
    },
  );
  // The last byte, part of the checksum, is held back until the client's gunzip has
  // ended, so the response ends after it.
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write(
        `HTTP/1.1 200 OK\r\nContent-Encoding: gzip, deflate\r\nContent-Length: ${String(truncated.length)}\r\nConnection: close\r\n\r\n`,
      );
      socket.write(truncated.subarray(0, -1));
      void gunzipEnded.then(() => socket.end(truncated.subarray(-1)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${String(port)}/stacked`,
      method: 'GET',
      headers: {},
    });

    expect(createGunzip).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(response.isStreamError).toBe(true);
  } finally {
    createGunzip.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);

test('a streamed body cut by a parser error carries it as a cause that is not enumerable', async () => {
  // The bad chunk after the good one, in a packet of its own, so the parser fails once
  // the stream has started.
  const sockets: Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write(
        'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n',
        () => {
          setTimeout(() => socket.write('ZZ\r\nsecret-body-bytes\r\n'), 30);
        },
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const raw = {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  try {
    const sink = Object.assign(new EventEmitter(), {
      write(_chunk: Uint8Array, cb?: (err?: Error | null) => void) {
        cb?.();
        return true;
      },
      end(cb?: (err?: Error | null) => void) {
        cb?.();
      },
      destroy() {},
    });
    const result = await new NodeAdapter().send({
      ...makeAdapterRequest(`http://127.0.0.1:${raw.port}/`),
      streamResponse: () => sink,
    });

    expect(result.isStreamError).toBe(true);
    expect(result.streamErrorCode).toBe('stream_response_error');
    expect(result.errorCause?.cause).toBeDefined();
    expect(Object.keys(result.errorCause as object)).not.toContain('cause');
    expect(JSON.stringify(result.errorCause)).not.toContain('rawPacket');
  } finally {
    await raw.close();
  }
});

test.each([
  ['a 200 with neither framing header', 'HTTP/1.1 200 OK\r\n\r\nhello'],
  ['a 205 with neither framing header', 'HTTP/1.1 205 Reset Content\r\n\r\n'],
  [
    'a 413 whose Transfer-Encoding does not end in chunked',
    'HTTP/1.1 413 Payload Too Large\r\nTransfer-Encoding: identity\r\n\r\nbig',
  ],
])(
  'an upload %s cuts short is settled as the close, not reported to the host',
  async (_label, answer) => {
    const sockets: Socket[] = [];
    const server = net.createServer((socket) => {
      sockets.push(socket);
      let isAnswered = false;
      socket.on('error', () => {});
      socket.on('data', (data) => {
        if (!isAnswered && data.toString('latin1').includes('\r\n\r\n')) {
          isAnswered = true;
          socket.pause();
          socket.end(answer);
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const reports: unknown[] = [];
    const onError = (event: Event): void => {
      reports.push((event as ErrorEvent).error);
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);

    try {
      const response = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${String(port)}/upload`,
        method: 'POST',
        headers: {},
        body: new Uint8Array(8 * 1024 * 1024),
      });
      const outcome = await response.requestBodySettled;

      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe(
        'Request body upload ended: the answer closed the connection',
      );
      expect(reports).toEqual([]);
    } finally {
      globalThis.removeEventListener('error', onError);
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  30_000,
);

test('an upload a Connection: close answer that fails to decode ends is not settled as the close', async () => {
  // The answer is still arriving - its Content-Length is past what is sent - when the
  // decoder fails and tears the connection down, so the upload is ended by this adapter,
  // not by the answer's close.
  const corrupt = Buffer.concat([
    zlib.gzipSync(Buffer.from('ok')).subarray(0, 10),
    Buffer.alloc(64, 0xff),
  ]);
  const sockets: Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    let isAnswered = false;
    socket.on('error', () => {});
    socket.on('data', (data) => {
      if (!isAnswered && data.toString('latin1').includes('\r\n\r\n')) {
        isAnswered = true;
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${String(corrupt.length * 2)}\r\nConnection: close\r\n\r\n`,
        );
        socket.write(corrupt);
        socket.pause();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${String(port)}/upload`,
      method: 'POST',
      headers: {},
      body: new Uint8Array(32 * 1024 * 1024),
    });

    expect(response.status).toBe(200);
    expect(response.isStreamError).toBe(true);
    const outcome = await response.requestBodySettled;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).not.toBe(
      'Request body upload ended: the answer closed the connection',
    );
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);

test.each([
  ['Connection: close', 'HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n'],
  ['HTTP/1.0', 'HTTP/1.0 200 OK\r\n\r\n'],
])(
  'an answer with no length of its own, cut by an upload that fails behind it, is a stream error (%s)',
  async (_kind, head) => {
    // The server answers at once and trickles a body it ends by closing the connection;
    // the upload's source yields half its size, so its writer fails mid-answer.
    const sockets: Socket[] = [];
    const server = net.createServer((socket) => {
      sockets.push(socket);
      let isAnswered = false;
      socket.on('error', () => {});
      socket.on('data', (data) => {
        if (isAnswered || !data.toString('latin1').includes('\r\n\r\n')) {
          return;
        }

        isAnswered = true;
        socket.write(head);
        const timer = setInterval(() => {
          if (socket.destroyed) {
            clearInterval(timer);
          } else {
            socket.write('a');
          }
        }, 50);
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const streamSpy = spyOn(Blob.prototype, 'stream').mockImplementation(
      function (this: Blob) {
        const half = Math.floor(this.size / 2);

        return new ReadableStream<Uint8Array<ArrayBuffer>>({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            controller.enqueue(new Uint8Array(half));
            controller.close();
          },
        });
      },
    );
    const onError = (event: Event): void => {
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);
    try {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(1024)]), 'short.bin');

      const response = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${String(port)}/upload`,
        method: 'POST',
        headers: {},
        body: form,
      });

      expect(response.status).toBe(200);
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_response_error');
      expect(response.body).toBeNull();
      expect(await response.requestBodySettled).toBeInstanceOf(Error);
    } finally {
      globalThis.removeEventListener('error', onError);
      streamSpy.mockRestore();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  30_000,
);

test('a 205 carrying bytes after an upload has gone out keeps its connection, as fetch keeps it', async () => {
  const raw = await listenRaw205(
    'HTTP/1.1 205 Reset Content\r\nContent-Length: 13\r\n\r\nReset Content',
  );
  try {
    const adapter = new NodeAdapter();
    for (let index = 0; index < 2; index++) {
      const response = await adapter.send({
        requestURL: `http://127.0.0.1:${raw.port}/`,
        method: 'POST',
        headers: {},
        body: 'x',
      });

      expect(response.status).toBe(205);
      expect(response.body).toBeNull();

      // Answered before its bytes are read: the connection goes back to the pool once
      // they end.
      while (
        !Object.entries(http.globalAgent.freeSockets).some(
          ([name, sockets]) =>
            name.startsWith(`127.0.0.1:${raw.port}:`) &&
            (sockets?.length ?? 0) > 0,
        )
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    expect(raw.connections()).toBe(1);
  } finally {
    await raw.close();
  }
});

test('an upload a 205 answers goes out in full, however much of it the socket had taken', async () => {
  // Read slowly, so whether the upload is still going out when the answer lands depends
  // on the socket's buffers: neither way is it cut off under the server.
  const uploadSize = 4 * 1024 * 1024;
  const raw = await listenRaw205(
    'HTTP/1.1 205 Reset Content\r\nContent-Length: 13\r\n\r\nReset Content',
    2,
  );
  try {
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${raw.port}/upload`,
      method: 'PUT',
      headers: {},
      body: new Uint8Array(uploadSize).fill(0x61),
    });

    expect(response.status).toBe(205);
    expect(response.body).toBeNull();
    expect(await response.requestBodySettled).toBeUndefined();

    while (raw.receivedBytes() < uploadSize && raw.closedSockets() === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(raw.receivedBytes()).toBe(uploadSize);
  } finally {
    await raw.close();
  }
});

test('bytes behind an answered 205 that pass the limit during an upload leave the upload going', async () => {
  // 100 KiB of stray chunked bytes against a 64 KiB limit, sent with the head while a
  // 32 MiB upload is read slowly: dropped as they come, the upload goes out in full, and
  // the connection is let go once it has.
  const uploadSize = 32 * 1024 * 1024;
  const stray = 100 * 1024;
  const raw = await listenRaw205(
    'HTTP/1.1 205 Reset Content\r\nTransfer-Encoding: chunked\r\n\r\n' +
      `${stray.toString(16)}\r\n${'x'.repeat(stray)}\r\n`,
    1,
  );
  try {
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${raw.port}/upload`,
      method: 'PUT',
      headers: {},
      body: new Uint8Array(uploadSize).fill(0x61),
      maxResponseBytes: 64 * 1024,
    });

    expect(response.status).toBe(205);
    expect(response.body).toBeNull();
    expect(await response.requestBodySettled).toBeUndefined();

    while (raw.receivedBytes() < uploadSize && raw.closedSockets() === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(raw.receivedBytes()).toBe(uploadSize);

    const uploadedAt = performance.now();
    while (raw.closedSockets() === 0 && performance.now() - uploadedAt < 8000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(raw.closedSockets()).toBe(1);
  } finally {
    await raw.close();
  }
}, 30_000);

test('a 205 with no length held open after its upload lets its connection go after a quiet window', async () => {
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

    while (raw.closedSockets() === 0) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(4900);
  } finally {
    await raw.close();
  }
}, 20_000);

test("the caller's signal ends the read behind an answered 205", async () => {
  // Bytes that keep coming, under the limit: only the signal can end the read, as it ends
  // the same read behind a `fetch` answer.
  const raw = await listenRaw205(
    'HTTP/1.1 205 Reset Content\r\nTransfer-Encoding: chunked\r\n\r\n',
  );
  const trickle = setInterval(() => {
    raw.writeToAll('1\r\nx\r\n');
  }, 50);
  try {
    const controller = new AbortController();
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${raw.port}/`,
      method: 'POST',
      headers: {},
      body: 'x',
      signal: controller.signal,
    });

    expect(response.status).toBe(205);

    controller.abort();

    while (raw.closedSockets() === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(raw.closedSockets()).toBe(1);
  } finally {
    clearInterval(trickle);
    await raw.close();
  }
});

test('bytes trickled behind an answered 205 hold its connection for three windows at most', async () => {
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
}, 30_000);

test('an answered 205 does not count a quiet window its upload ended inside, and keeps its connection past it', async () => {
  // On fake timers, so the upload ends at a known point inside the first window: 1.5 s
  // before its end. That window was not quiet, so the connection is kept past it; the
  // next, which begins with the writer done and stays quiet, lets it go at its end.
  const parked: Array<() => void> = [];
  const req = new MockClientRequest((_data, callback) => {
    parked.push(() => callback?.(null));
    return true;
  });
  const res = new MockIncomingMessage(205, { 'content-length': '13' });
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(res as unknown as http.IncomingMessage);
      });
      return req as unknown as http.ClientRequest;
    },
  );
  jest.useFakeTimers();

  try {
    const response = await new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'PUT',
      headers: {},
      body: 'x'.repeat(256 * 1024),
    });

    expect(response.status).toBe(205);

    jest.advanceTimersByTime(UPLOAD_STALL_GRACE_MS - 1500);
    while (!req.ended) {
      parked.shift()?.();
      await new Promise((resolve) => setImmediate(resolve));
    }

    // The first window's end, with the upload ended inside it.
    jest.advanceTimersByTime(1500);
    expect(req.destroyed).toBe(false);

    // Up to the second window's end, quiet with the writer done.
    jest.advanceTimersByTime(UPLOAD_STALL_GRACE_MS - 1);
    expect(req.destroyed).toBe(false);
    jest.advanceTimersByTime(1);
    expect(req.destroyed).toBe(true);
  } finally {
    jest.useRealTimers();
    requestSpy.mockRestore();
  }
});

/**
 * A request whose writes are accepted a tick later and whose `end()` leaves its last bytes
 * unflushed until `flush()`, as a socket's send buffer does.
 */
class BufferingClientRequest extends MockClientRequest {
  public writableEnded = false;
  public writableFinished = false;

  constructor() {
    super((_data, callback) => {
      setImmediate(() => callback?.(null));
      return true;
    });
  }

  public override end(): void {
    super.end();
    this.writableEnded = true;
  }

  public flush(): void {
    this.writableFinished = true;
    this.emit('finish');
  }
}

async function waitUntil(condition: () => boolean): Promise<void> {
  while (!condition()) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('a 205 that answers an upload and declares more than the limit lets its connection go once the upload has gone out', async () => {
  const req = new BufferingClientRequest();
  const res = new MockIncomingMessage(205, {
    'content-length': String(10 * 1024 * 1024 * 1024),
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(res as unknown as http.IncomingMessage);
      });
      return req as unknown as http.ClientRequest;
    },
  );

  try {
    const response = await new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'POST',
      headers: {},
      body: 'x'.repeat(256 * 1024),
      maxResponseBytes: 10,
    });

    expect(response.status).toBe(205);
    expect(response.body).toBeNull();

    await waitUntil(() => req.writableEnded);

    expect(req.destroyed).toBe(false);

    req.flush();

    expect(req.destroyed).toBe(true);
    expect(await response.requestBodySettled).toBeUndefined();
  } finally {
    requestSpy.mockRestore();
  }
});

test('a 205 that declares more than the limit with nothing being uploaded lets its connection go at once', async () => {
  const req = new MockClientRequest();
  const res = new MockIncomingMessage(205, {
    'content-length': String(10 * 1024 * 1024 * 1024),
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(res as unknown as http.IncomingMessage);
      });
      return req as unknown as http.ClientRequest;
    },
  );

  try {
    const response = await new NodeAdapter().send({
      requestURL: 'http://example.test/',
      method: 'GET',
      headers: {},
      maxResponseBytes: 10,
    });

    expect(response.status).toBe(205);
    expect(response.body).toBeNull();
    expect(req.destroyed).toBe(true);
  } finally {
    requestSpy.mockRestore();
  }
});

test('bytes past the limit behind an answered 205 wait for an ended upload to flush, and let its connection go as it does', async () => {
  const req = new BufferingClientRequest();
  // No length and no end: the 205 never closes on its own.
  const res = new MockIncomingMessage(205, {});
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(res as unknown as http.IncomingMessage);
      });
      return req as unknown as http.ClientRequest;
    },
  );

  try {
    const response = await new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'POST',
      headers: {},
      body: 'x'.repeat(256 * 1024),
      maxResponseBytes: 10,
    });

    expect(response.status).toBe(205);

    // Ended, its last bytes still buffered, when the limit is passed.
    await waitUntil(() => req.writableEnded);
    res.emit('data', Buffer.alloc(100));

    expect(req.destroyed).toBe(false);

    req.flush();

    expect(req.destroyed).toBe(true);
    expect(await response.requestBodySettled).toBeUndefined();
  } finally {
    requestSpy.mockRestore();
  }
});

test('the stall watchdog timer is cleared once an early-ack upload finishes', async () => {
  // Left pending once the writer finishes, the watchdog armed as the early response
  // closed would only return on its tick, but until then it would hold the request's
  // whole scope - the delivered response body among it - for up to five seconds.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': '2' });
    res.write('ok');
    req.on('data', () => {
      req.pause();
      setTimeout(() => req.resume(), 2);
    });
    req.on('end', () => res.end());
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as { port: number };
  const watchdogTimers: unknown[] = [];
  const cleared = new Set<unknown>();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const setTimeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
    handler: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const timer = realSetTimeout(handler, delay, ...args);

    // The stall watchdog's alone: the 205 drain and other tests' windows are 5 s too.
    if (
      delay === 5_000 &&
      (new Error().stack ?? '').includes('watchForStalledUpload')
    ) {
      watchdogTimers.push(timer);
    }

    return timer;
  }) as typeof setTimeout);
  const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(
    ((timer?: Parameters<typeof clearTimeout>[0]) => {
      cleared.add(timer);
      realClearTimeout(timer);
    }) as typeof clearTimeout,
  );

  try {
    const response = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${port}/upload`,
      method: 'PUT',
      headers: {},
      // Read slowly and large enough to outlast the response on a runner whose socket
      // buffers take a few megabytes.
      body: 'x'.repeat(32 * 1024 * 1024),
    });

    expect(response.status).toBe(200);
    expect(await response.requestBodySettled).toBeUndefined();
    // Armed as the response closed with the upload still going, and cleared with it.
    expect(watchdogTimers.length).toBeGreaterThan(0);
    expect(cleared.has(watchdogTimers.at(-1))).toBe(true);
  } finally {
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    server.closeAllConnections();
    server.close();
  }
}, 10000);

describe('NodeAdapter - unsupported bodies and per-request option reads', () => {
  /** A stand-in `ClientRequest` that fails as soon as it is ended. */
  const failingRequest = (): http.ClientRequest => {
    const req = new EventEmitter();
    const stub = req as unknown as Record<string, unknown>;
    stub.setHeader = () => {};
    stub.getHeaders = () => ({});
    stub.destroy = () => {};
    stub.end = () => {
      queueMicrotask(() =>
        req.emit(
          'error',
          Object.assign(new Error('captured'), { code: 'ECONNRESET' }),
        ),
      );
    };

    return req as unknown as http.ClientRequest;
  };

  test('an unsupported body is refused before the upload starts and before the request is created', async () => {
    const httpSpy = spyOn(http, 'request');
    const httpsSpy = spyOn(https, 'request');
    try {
      for (const body of [new ArrayBuffer(4), new Blob(['x']), { a: 1 }]) {
        const uploads: unknown[] = [];
        const outcome = await new NodeAdapter()
          .send({
            requestURL: 'http://unsupported-body.test/x',
            method: 'POST',
            headers: {},
            body: body as unknown as AdapterRequest['body'],
            onUploadProgress: (event) => {
              uploads.push(event);
            },
          })
          .then(
            () => undefined,
            (error: unknown) => error as Record<PropertyKey, unknown>,
          );

        expect(String(outcome?.message)).toBe(
          'NodeAdapter sends a string, Uint8Array or FormData body; serialize other bodies first',
        );
        expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
        expect(uploads).toEqual([]);
      }

      expect(httpSpy).not.toHaveBeenCalled();
      expect(httpsSpy).not.toHaveBeenCalled();
    } finally {
      httpSpy.mockRestore();
      httpsSpy.mockRestore();
    }
  });

  test('socketPath, servername and mtls are each read once per request', async () => {
    const reads = { socketPath: 0, servername: 0, mtls: 0 };
    // Each answers one value on its first read and another on every read after.
    const config = {
      get socketPath() {
        reads.socketPath++;

        return reads.socketPath === 1 ? '/tmp/first.sock' : undefined;
      },
      get servername() {
        reads.servername++;

        return reads.servername === 1 ? 'first.test' : 'second.test';
      },
      get mtls() {
        reads.mtls++;

        return reads.mtls === 1
          ? { cert: 'first-cert', key: 'first-key' }
          : { cert: 'second-cert', key: 'second-key' };
      },
    } as NodeAdapterConfig;
    const adapter = new NodeAdapter(config);
    // Construction checks the config; only the request's reads are counted.
    reads.socketPath = 0;
    reads.servername = 0;
    reads.mtls = 0;

    let captured: https.RequestOptions | undefined;
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured = options;

      return failingRequest();
    }) as unknown as typeof https.request);

    try {
      await adapter.send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
      });
    } finally {
      spy.mockRestore();
    }

    expect(reads).toEqual({ socketPath: 1, servername: 1, mtls: 1 });
    expect(captured?.socketPath).toBe('/tmp/first.sock');
    expect(captured?.servername).toBe('first.test');
    expect(captured?.cert).toBe('first-cert');
    expect(captured?.key).toBe('first-key');
  });

  test("an encrypted key's passphrase is handed to TLS, and an option set later is checked as it is read", async () => {
    const config: NodeAdapterConfig = {
      mtls: {
        cert: 'cert-pem',
        key: 'encrypted-key-pem',
        passphrase: 'secret',
      },
    };
    const adapter = new NodeAdapter(config);
    let captured: https.RequestOptions | undefined;
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured = options;

      return failingRequest();
    }) as unknown as typeof https.request);

    try {
      await adapter.send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
      });

      expect(captured?.passphrase).toBe('secret');

      // Set on the live config after construction: refused on the request that reads it,
      // as non-retryable, rather than sent with no client certificate.
      captured = undefined;
      (config as Record<string, unknown>).mtls = 'client.pem';
      let refusal: unknown;
      try {
        await adapter.send({
          requestURL: 'https://api.test/x',
          method: 'GET',
          headers: {},
        });
      } catch (error) {
        refusal = error;
      }

      expect((refusal as Error).message).toBe(
        'NodeAdapter mtls must be an object with cert and key (got string)',
      );
      expect(
        (refusal as Record<string, unknown>)[
          NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
        ],
      ).toBe(true);
      expect(captured).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test('a trust anchor, certificate or key that is not text reaches TLS as a Buffer of its bytes', async () => {
    // The shared connection pool tells TLS setups apart by these values' text, and a
    // `DataView` or an `ArrayBuffer` reads as the same `[object ...]` whatever it holds:
    // passed on as they are, one adapter's connection would be reused by another trusting
    // a different CA or presenting a different certificate.
    const { caCert, good } = getRevocationFixtures();
    const bytes = (text: string) => Buffer.from(text);
    const asDataView = (text: string) => {
      const b = bytes(text);
      return new DataView(b.buffer, b.byteOffset, b.byteLength);
    };
    const asArrayBuffer = (text: string) => new Uint8Array(bytes(text)).buffer;

    const captured: https.RequestOptions[] = [];
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured.push(options);

      return failingRequest();
    }) as unknown as typeof https.request);
    const send = (adapter: NodeAdapter) =>
      adapter.send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
      });

    try {
      for (const ca of [
        asArrayBuffer(caCert),
        asDataView(caCert),
        new Uint16Array(
          new Uint8Array(bytes(caCert + 'x'.repeat(caCert.length % 2))).buffer,
        ),
      ]) {
        await send(new NodeAdapter({ ca }));
      }
      for (const asBytes of [asDataView, asArrayBuffer]) {
        await send(
          new NodeAdapter({
            mtls: {
              cert: asBytes(good.cert) as never,
              key: asBytes(good.key) as never,
            },
          }),
        );
      }

      expect(captured).toHaveLength(5);
      for (const options of captured.slice(0, 2)) {
        expect(Buffer.isBuffer(options.ca)).toBe(true);
        expect(String(options.ca)).toBe(caCert);
      }
      expect(Buffer.isBuffer(captured[2].ca)).toBe(true);
      for (const options of captured.slice(3)) {
        expect(Buffer.isBuffer(options.cert)).toBe(true);
        expect(String(options.cert)).toBe(good.cert);
        expect(Buffer.isBuffer(options.key)).toBe(true);
        expect(String(options.key as Buffer)).toBe(good.key);
      }
    } finally {
      spy.mockRestore();
    }
  });
  test('an ArrayBuffer certificate detached after it was checked is sent as it was checked', async () => {
    const { good } = getRevocationFixtures();
    const cert = new Uint8Array(Buffer.from(good.cert)).buffer;
    const config: NodeAdapterConfig = {
      mtls: { cert, key: good.key },
    };
    const adapter = new NodeAdapter(config);
    // Read after the certificate is checked, on the request.
    Object.defineProperty(config, 'servername', {
      enumerable: true,
      get: () => {
        structuredClone(cert, { transfer: [cert] });
        return undefined;
      },
    });
    let captured: https.RequestOptions | undefined;
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured = options;

      return failingRequest();
    }) as unknown as typeof https.request);

    try {
      await adapter.send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
      });

      expect(Buffer.isBuffer(captured?.cert)).toBe(true);
      expect(String(captured?.cert)).toBe(good.cert);
    } finally {
      spy.mockRestore();
    }
  });

  test('a byte-form ca is copied once while its bytes are unchanged, and again once changed in place', async () => {
    const { caCert } = getRevocationFixtures();
    const ca = Buffer.from(caCert);
    const adapter = new NodeAdapter({ ca });
    const captured: https.RequestOptions[] = [];
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured.push(options);

      return failingRequest();
    }) as unknown as typeof https.request);
    const send = () =>
      adapter.send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
      });

    try {
      await send();
      await send();
      ca[0] = 0x20;
      await send();

      expect(captured).toHaveLength(3);
      expect(captured[1].ca).toBe(captured[0].ca);
      expect(captured[0].ca).not.toBe(ca);
      expect(captured[2].ca).not.toBe(captured[0].ca);
      expect(String(captured[2].ca)).toBe(' ' + caCert.slice(1));
      expect(String(captured[0].ca)).toBe(caCert);
    } finally {
      spy.mockRestore();
    }
  });

  test('a byte-form client certificate, key and mtls.ca are copied once while unchanged', async () => {
    const { caCert, good } = getRevocationFixtures();
    const cert = Buffer.from(good.cert);
    const key = new Uint8Array(Buffer.from(good.key)).buffer;
    const mtlsCA = new DataView(new Uint8Array(Buffer.from(caCert)).buffer);
    const adapter = new NodeAdapter({ mtls: { cert, key, ca: mtlsCA } });
    const captured: https.RequestOptions[] = [];
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured.push(options);

      return failingRequest();
    }) as unknown as typeof https.request);
    const send = () =>
      adapter.send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
      });

    try {
      await send();
      await send();
      cert[0] = 0x20;
      await send();

      expect(captured[1].cert).toBe(captured[0].cert);
      expect(captured[1].key).toBe(captured[0].key);
      expect(captured[1].ca).toBe(captured[0].ca);
      expect(String(captured[0].ca)).toBe(caCert);
      expect(captured[2].cert).not.toBe(captured[0].cert);
      expect(String(captured[2].cert)).toBe(' ' + good.cert.slice(1));
      expect(captured[2].key).toBe(captured[0].key);
    } finally {
      spy.mockRestore();
    }
  });

  test('a Proxy refused as TLS material is named as one, its traps never run', () => {
    let traps = 0;
    // Every trap counted, each answering as a Blob would.
    const counted = new Proxy(
      {},
      new Proxy(
        {},
        {
          get: (_handler, trap) => {
            return (...args: unknown[]) => {
              traps++;
              return trap === 'getPrototypeOf'
                ? Blob.prototype
                : Reflect.apply(
                    Reflect.get(Reflect, trap) as (...a: unknown[]) => unknown,
                    undefined,
                    args,
                  );
            };
          },
        },
      ),
    );

    expect(() => new NodeAdapter({ ca: counted } as never)).toThrow(
      'NodeAdapter ca must be PEM text or bytes, or a list of them (got a Proxy)',
    );
    expect(
      () => new NodeAdapter({ mtls: { cert: counted, key: 'k' } } as never),
    ).toThrow('NodeAdapter mtls.cert must be PEM text or bytes (got a Proxy)');
    expect(traps).toBe(0);
  });

  test('a ca set later that is no trust store is refused on the request that reads it', async () => {
    const config: NodeAdapterConfig = {};
    const adapter = new NodeAdapter(config);
    let captured: https.RequestOptions | undefined;
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured = options;

      return failingRequest();
    }) as unknown as typeof https.request);

    try {
      (config as Record<string, unknown>).ca = { pem: 'x' };
      let refusal: unknown;
      try {
        await adapter.send({
          requestURL: 'https://api.test/x',
          method: 'GET',
          headers: {},
        });
      } catch (error) {
        refusal = error;
      }

      expect((refusal as Error).message).toBe(
        'NodeAdapter ca must be PEM text or bytes, or a list of them (got a plain object)',
      );
      expect(
        (refusal as Record<string, unknown>)[
          NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
        ],
      ).toBe(true);
      expect(captured).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('NodeAdapter - request body bytes from another realm', () => {
  test('a Uint8Array body from another realm is sent as its bytes, through the client and directly', async () => {
    const received: number[][] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push(Array.from(Buffer.concat(chunks)));
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}/upload`;
    const foreign = () =>
      vm.runInNewContext('new Uint8Array([1, 2, 3])') as Uint8Array;

    try {
      const client = new HTTPClient({ adapter: new NodeAdapter() });
      const viaClient = await client.post(url).body(foreign()).send();
      expect(viaClient.status).toBe(204);

      const direct = await new NodeAdapter().send({
        requestURL: url,
        method: 'POST',
        headers: {},
        body: foreign(),
      });
      expect(direct.status).toBe(204);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    expect(received).toEqual([
      [1, 2, 3],
      [1, 2, 3],
    ]);
  });
});

describe('NodeAdapter - streamResponse header isolation and ca entry reads', () => {
  test('a streamResponse factory that writes into info.headers changes neither the response headers nor the cookie jar', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'x-a': 'server' });
      res.end('hello');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}/`;

    try {
      const jar = new CookieJar();
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        cookieJar: jar,
      });
      const response = await client
        .get(url)
        .streamResponse((info) => {
          const headers = info.headers;
          headers['x-a'] = 'factory';
          headers['set-cookie'] = ['planted=1; Path=/'];
          return new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          });
        })
        .send();

      expect(response.status).toBe(200);
      expect(response.headers['x-a']).toBe('server');
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(jar.getCookieHeaderString(url)).toBe('');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('each ca entry is read once per request, and the entry checked is the one sent', async () => {
    const reads: number[] = [0, 0];
    const entries = ['first-ca', 'second-ca'];
    const ca = new Proxy(entries, {
      get(target, key, receiver) {
        if (key === '0' || key === '1') {
          reads[Number(key)]++;
        }

        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const adapter = new NodeAdapter({ ca });
    // Construction checks `ca` too; only the request's reads are counted.
    reads.fill(0);

    let captured: https.RequestOptions | undefined;
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured = options;
      const req = new EventEmitter();
      const stub = req as unknown as Record<string, unknown>;
      stub.setHeader = () => {};
      stub.getHeaders = () => ({});
      stub.destroy = () => {};
      stub.end = () => {
        queueMicrotask(() =>
          req.emit(
            'error',
            Object.assign(new Error('captured'), { code: 'ECONNRESET' }),
          ),
        );
      };

      return req as unknown as http.ClientRequest;
    }) as unknown as typeof https.request);

    try {
      await adapter.send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
      });
    } finally {
      spy.mockRestore();
    }

    expect(reads).toEqual([1, 1]);
    expect(captured?.ca).toEqual(['first-ca', 'second-ca']);
  });
});

describe('NodeAdapter - ca list iteration', () => {
  test("a ca list is read by index, not through the caller's own Symbol.iterator", async () => {
    const withIterator = (entries: unknown[], yields: unknown[]): string[] => {
      Object.defineProperty(entries, Symbol.iterator, {
        value: function* () {
          yield* yields;
        },
      });
      return entries as string[];
    };

    // An empty entry is refused, whatever the iterator reports instead.
    expect(
      () => new NodeAdapter({ ca: withIterator(['', 'pem'], ['pem']) }),
    ).toThrow(/ca holds no certificate/);
    // A hole too: copied as a hole, it is read as the `undefined` it is.
    const holey: string[] = ['pem'];
    holey.length = 2;
    expect(
      () => new NodeAdapter({ ca: withIterator(holey, ['pem', 'pem']) }),
    ).toThrow(/ca holds no certificate/);

    const adapter = new NodeAdapter({
      ca: withIterator(['first-ca', 'second-ca'], ['evil-ca']),
    });
    let captured: https.RequestOptions | undefined;
    const spy = spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
    ) => {
      captured = options;
      const req = new EventEmitter();
      const stub = req as unknown as Record<string, unknown>;
      stub.setHeader = () => {};
      stub.getHeaders = () => ({});
      stub.destroy = () => {};
      stub.end = () => {
        queueMicrotask(() =>
          req.emit(
            'error',
            Object.assign(new Error('captured'), { code: 'ECONNRESET' }),
          ),
        );
      };

      return req as unknown as http.ClientRequest;
    }) as unknown as typeof https.request);

    try {
      await adapter.send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
      });
    } finally {
      spy.mockRestore();
    }

    expect(captured?.ca).toEqual(['first-ca', 'second-ca']);
  });
});

describe('NodeAdapter - request body copy', () => {
  test('the bytes it is handed are copied before send() returns, so a change made after it reaches nothing sent', async () => {
    const received: number[][] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push([...Buffer.concat(chunks)]);
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    try {
      const { port } = server.address() as { port: number };
      const body = new Uint8Array([1, 2, 3, 4]);
      const sending = new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        body,
      });
      // The client hands a built-in adapter the request's bytes uncopied, relying on this.
      body.fill(9);

      expect((await sending).status).toBe(200);
      expect(received).toEqual([[1, 2, 3, 4]]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('NodeAdapter - empty ca views', () => {
  test('an empty ca view is refused however its own byteLength getter answers', () => {
    class Claims extends Uint8Array {
      public override get byteLength(): number {
        return 1;
      }
    }

    expect(() => new NodeAdapter({ ca: new Claims(0) as Buffer })).toThrow(
      /ca holds no certificate/,
    );
    expect(
      () =>
        new NodeAdapter({
          mtls: {
            cert: 'cert',
            key: 'key',
            ca: ['pem', new Claims(0) as Buffer],
          },
        }),
    ).toThrow(/mtls\.ca holds no certificate/);
    // A string of whitespace holds no certificate either, a no-break space included.
    expect(() => new NodeAdapter({ ca: '\u00A0\n' })).toThrow(
      /ca holds no certificate/,
    );
    expect(
      () => new NodeAdapter({ ca: new Uint8Array(1) as Buffer }),
    ).not.toThrow();
  });
});

test.each([
  ['PUT', 'hello'],
  ['GET', null],
] as const)(
  'a Trailer request header on a %s is refused before anything is sent, and not retried',
  async (method, body) => {
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits++;
      req.resume();
      req.on('end', () => res.end('ok'));
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      let refusal: unknown;
      try {
        await new NodeAdapter().send(
          makeAdapterRequest(`${baseURL}/`, {
            method,
            headers: { trailer: 'x-checksum' },
            body,
          }),
        );
      } catch (error) {
        refusal = error;
      }

      expect(refusal).toBeInstanceOf(TypeError);
      expect(errorText(refusal)).toContain(
        'a Trailer request header is not supported',
      );

      const client = makeClient({}, baseURL, {
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
      });
      const request = client
        .put('/')
        .headers({ trailer: 'x-checksum' })
        .text('hello');
      await request.send();
      expect(request.error?.code).toBe('adapter_error');
      expect(request.attemptCount).toBe(1);
      expect(hits).toBe(0);
    } finally {
      server.close();
    }
  },
);

/** A raw server that answers every request with `answer` as soon as it arrives. */
async function listenRawAnswer(answer: string): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', () => {
      socket.write(answer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('a buffered body a parser error cuts short carries that error as its cause', async () => {
  // One good chunk, then a chunk size that is not one: the runtime reports the parser
  // error on the request, and the response sees only its abort.
  const raw = await listenRawAnswer(
    'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\nZZZ\r\n',
  );
  try {
    const response = await new NodeAdapter().send(
      makeAdapterRequest(`http://127.0.0.1:${raw.port}/`),
    );

    expect(response.status).toBe(200);
    expect(response.isStreamError).toBe(true);
    expect(response.errorCause?.cause).toBeInstanceOf(Error);
  } finally {
    await raw.close();
  }
});

test('a 101 without an Upgrade header is refused as a protocol switch, not answered', async () => {
  const raw = await listenRawAnswer('HTTP/1.1 101 Switching Protocols\r\n\r\n');
  try {
    let refusal: unknown;
    try {
      await new NodeAdapter().send(
        makeAdapterRequest(`http://127.0.0.1:${raw.port}/`),
      );
    } catch (error) {
      refusal = error;
    }

    expect(refusal).toBeInstanceOf(TypeError);
    expect((refusal as Error).message).toBe(
      'NodeAdapter received a protocol switch it cannot read',
    );
    expect(
      (refusal as Record<PropertyKey, unknown>)[
        NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
      ],
    ).toBe(true);

    const request = makeClient({}, `http://127.0.0.1:${raw.port}`, {
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
    }).get('/');
    await request.send();
    expect(request.error?.code).toBe('adapter_error');
    expect(request.attemptCount).toBe(1);
  } finally {
    await raw.close();
  }
});

test.each([
  ['GET', null],
  ['POST', 'payload'],
] as const)(
  'a 101 with Connection: Upgrade and an Upgrade header is refused as a protocol switch: %s',
  async (method, body) => {
    const raw = await listenRawAnswer(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: foo\r\n\r\n',
    );
    try {
      let refusal: unknown;
      try {
        await new NodeAdapter().send(
          makeAdapterRequest(`http://127.0.0.1:${raw.port}/`, { method, body }),
        );
      } catch (error) {
        refusal = error;
      }

      expect(refusal).toBeInstanceOf(TypeError);
      expect((refusal as Error).message).toBe(
        'NodeAdapter received a protocol switch it cannot read',
      );
      expect(
        (refusal as Record<PropertyKey, unknown>)[
          NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
        ],
      ).toBe(true);
    } finally {
      await raw.close();
    }
  },
);

/** Every `ErrorEvent` put on the host's `'error'` channel until `stop` is called. */
function collectHostReports(): { reports: Event[]; stop: () => void } {
  const reports: Event[] = [];
  const onError = (event: Event): void => {
    reports.push(event);
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);

  return {
    reports,
    stop: () => {
      globalThis.removeEventListener('error', onError);
    },
  };
}

test('an upload whose write fails once a Connection: close answer has half-closed its connection is not reported to the host', async () => {
  // The answer has arrived in full and the runtime has ended the connection's writing
  // side as it asked, but the response has not closed yet when the write fails.
  const parked: Array<(error: Error | null) => void> = [];
  const socket = { writableEnded: false, destroyed: false };
  const req = Object.assign(
    new MockClientRequest((_data, callback) => {
      parked.push((error) => callback?.(error));
      return true;
    }),
    { socket },
  );
  const res = Object.assign(
    new MockIncomingMessage(413, {
      connection: 'close',
      'content-length': '4',
    }),
    { complete: false },
  );
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(res as unknown as http.IncomingMessage);
      });
      return req as unknown as http.ClientRequest;
    },
  );
  const host = collectHostReports();

  try {
    const sending = new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'PUT',
      headers: {},
      body: 'x'.repeat(256 * 1024),
    });
    await waitUntil(() => parked.length > 0);
    res.emit('data', Buffer.from('nope'));
    res.complete = true;
    res.emit('end');
    const response = await sending;

    expect(response.status).toBe(413);

    socket.writableEnded = true;
    parked.shift()?.(new Error('write EPIPE'));

    expect(await response.requestBodySettled).toBeInstanceOf(Error);
    await new Promise((resolve) => setImmediate(resolve));
    expect(host.reports).toEqual([]);
  } finally {
    res.emit('close');
    host.stop();
    requestSpy.mockRestore();
  }
});

/**
 * Runs every five-second timer NodeAdapter arms after 1 ms instead, counting each one that
 * fires, so a test can step through grace windows by count.
 */
function shortenGraceWindows(): { fired: () => number; restore: () => void } {
  let fired = 0;
  const realSetTimeout = globalThis.setTimeout;
  const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((
    handler: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (
      delay === 5_000 &&
      (new Error().stack ?? '').includes('adapters/node-adapter.ts')
    ) {
      return realSetTimeout(() => {
        fired++;
        handler(...args);
      }, 1);
    }

    return realSetTimeout(handler, delay, ...args);
  }) as typeof setTimeout);

  return {
    fired: () => fired,
    restore: () => {
      spy.mockRestore();
    },
  };
}

test('an ended upload that never flushes behind an answered 205 lets its connection go at the drain cap', async () => {
  // The server stopped reading: the request is ended, its last bytes never flush, and
  // the 205 behind it never ends.
  const req = new BufferingClientRequest();
  const res = new MockIncomingMessage(205, {});
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(res as unknown as http.IncomingMessage);
      });
      return req as unknown as http.ClientRequest;
    },
  );
  const windows = shortenGraceWindows();

  try {
    const response = await new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'POST',
      headers: {},
      body: 'x'.repeat(256 * 1024),
    });

    expect(response.status).toBe(205);

    await waitUntil(() => req.writableEnded);
    const firedAtEnd = windows.fired();
    await waitUntil(() => req.destroyed || windows.fired() >= firedAtEnd + 10);

    expect(req.destroyed).toBe(true);
    expect(req.writableFinished).toBe(false);
  } finally {
    windows.restore();
    requestSpy.mockRestore();
  }
});

/**
 * Makes every five-second timer NodeAdapter arms throw, as a timer that cannot be
 * scheduled.
 */
function refuseGraceWindows(): () => void {
  const realSetTimeout = globalThis.setTimeout;
  const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((
    handler: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (
      delay === 5_000 &&
      (new Error().stack ?? '').includes('adapters/node-adapter.ts')
    ) {
      throw new Error('timer refused');
    }

    return realSetTimeout(handler, delay, ...args);
  }) as typeof setTimeout);

  return () => {
    spy.mockRestore();
  };
}

test('an answered 205 whose drain cannot be timed lets its connection and abort listener go', async () => {
  const req = new MockClientRequest();
  const res = new MockIncomingMessage(205, {});
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(res as unknown as http.IncomingMessage);
      });
      return req as unknown as http.ClientRequest;
    },
  );
  let listeners = 0;
  const signal = {
    aborted: false,
    addEventListener: () => {
      listeners++;
    },
    removeEventListener: () => {
      listeners--;
    },
  } as unknown as AbortSignal;
  const restoreTimers = refuseGraceWindows();

  try {
    const response = await new NodeAdapter().send(
      makeAdapterRequest('http://example.test/', { signal }),
    );

    expect(response.status).toBe(205);
    expect(req.destroyed).toBe(true);
    expect(listeners).toBe(0);
  } finally {
    restoreTimers();
    requestSpy.mockRestore();
  }
});

test('an upload left running as its response closes is not thrown over when its watchdog cannot be timed', async () => {
  const req = new MockClientRequest(() => true);
  const res = new MockIncomingMessage(200, { 'content-length': '2' });
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      const cb = callback as ((res: http.IncomingMessage) => void) | undefined;
      queueMicrotask(() => {
        cb?.(res as unknown as http.IncomingMessage);
      });
      return req as unknown as http.ClientRequest;
    },
  );

  try {
    const sending = new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'PUT',
      headers: {},
      body: 'x',
    });
    await waitUntil(() => res.listenerCount('end') > 0);
    res.emit('data', Buffer.from('ok'));
    res.emit('end');

    expect((await sending).status).toBe(200);

    const restoreTimers = refuseGraceWindows();
    try {
      expect(() => res.emit('close')).not.toThrow();
    } finally {
      restoreTimers();
    }
  } finally {
    requestSpy.mockRestore();
  }
});

test.each(['the request fails', 'a body write fails'] as const)(
  'a signal read as aborted when %s behind a buffering answer is answered as the abort, the answer kept',
  async (how) => {
    const parked: Array<(error: Error | null) => void> = [];
    const req = new MockClientRequest((_data, callback) => {
      parked.push((error) => callback?.(error));
      return true;
    });
    const res = new MockIncomingMessage(200, {
      'set-cookie': ['id=1'],
      'content-length': '10',
    });
    let respond: ((res: http.IncomingMessage) => void) | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        respond = callback as (res: http.IncomingMessage) => void;
        return req as unknown as http.ClientRequest;
      },
    );
    let isAborted = false;
    const signal = {
      get aborted() {
        return isAborted;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as AbortSignal;

    try {
      const sending = new NodeAdapter().send({
        requestURL: 'http://example.test/upload',
        method: 'PUT',
        headers: {},
        body: 'x',
        signal,
      });
      await waitUntil(() => parked.length > 0);
      respond?.(res as unknown as http.IncomingMessage);
      res.emit('data', Buffer.from('part'));
      isAborted = true;
      if (how === 'the request fails') {
        req.emit('error', new Error('socket reset'));
      } else {
        parked.shift()?.(new Error('write EPIPE'));
      }

      const caught = await sending.then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

      expect((caught as unknown as Error).name).toBe('AbortError');
      expect(caught?.[STREAM_ABORT_STATUS_KEY]).toBe(200);
      expect(caught?.[STREAM_ABORT_HEADERS_KEY]).toEqual({
        'set-cookie': ['id=1'],
        'content-length': '10',
      });
      expect(req.destroyed).toBe(true);
    } finally {
      requestSpy.mockRestore();
    }
  },
);

test('a signal read as aborted from the 0% upload progress event sends no body', async () => {
  const writes: unknown[] = [];
  const req = new MockClientRequest((data, callback) => {
    writes.push(data);
    callback?.(null);
    return true;
  });
  const requestSpy = spyOn(http, 'request').mockImplementation(
    () => req as unknown as http.ClientRequest,
  );
  let isAborted = false;
  const signal = {
    get aborted() {
      return isAborted;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as AbortSignal;

  try {
    const sending = new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'PUT',
      headers: {},
      body: 'hello',
      signal,
      onUploadProgress: (event) => {
        if (event.progress === 0) {
          isAborted = true;
        }
      },
    });
    const outcome = await Promise.race([
      sending.then(
        () => 'resolved',
        (error: unknown) => error,
      ),
      raceSentinel(2_000, 'unsettled'),
    ]);

    expect((outcome as Error).name).toBe('AbortError');
    expect(writes).toEqual([]);
    expect(req.ended).toBe(false);
    expect(req.destroyed).toBe(true);
  } finally {
    requestSpy.mockRestore();
  }
});

test('a sink whose setup getter cancels the request is let go at once', async () => {
  const req = new MockClientRequest();
  const res = new MockIncomingMessage(200, { 'content-length': '4' });
  let respond: ((res: http.IncomingMessage) => void) | undefined;
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      respond = callback as (res: http.IncomingMessage) => void;
      return req as unknown as http.ClientRequest;
    },
  );
  const controller = new AbortController();
  // Hand-written: its `destroy()` emits no `'close'`, so nothing else ends the pipe.
  class CancellingSink extends EventEmitter {
    public get errored(): null {
      controller.abort();
      return null;
    }

    public write(): boolean {
      return true;
    }

    public end(): void {}

    public destroy(): void {}
  }
  const sink = new CancellingSink();

  try {
    const sending = new NodeAdapter().send(
      makeAdapterRequest('http://example.test/', {
        signal: controller.signal,
        streamResponse: () => sink,
      }),
    );
    await waitUntil(() => respond !== undefined);
    respond?.(res as unknown as http.IncomingMessage);

    const caught = await sending.then(
      () => undefined,
      (error: unknown) => error as Error,
    );

    expect(caught?.name).toBe('AbortError');
    expect(sink.listenerCount('drain')).toBe(0);
    expect(res.listenerCount('data')).toBe(0);
  } finally {
    requestSpy.mockRestore();
  }
});

test.each([
  ['before its factory is called', false],
  ['while its factory sets up', true],
] as const)(
  'an abort %s, on a runtime that closes the response as the request is destroyed, is answered as the abort',
  async (_when, isFactoryCalled) => {
    const res = Object.assign(new MockIncomingMessage(200, {}), {
      complete: false,
    });
    // Emitted from inside `destroy()`, where Node emits them a tick later.
    class ClosingClientRequest extends MockClientRequest {
      public override destroy(): this {
        super.destroy();
        res.emit('aborted');
        res.emit('close');
        return this;
      }
    }
    const req = new ClosingClientRequest();
    let respond: ((res: http.IncomingMessage) => void) | undefined;
    const requestSpy = spyOn(http, 'request').mockImplementation(
      (_options, callback) => {
        respond = callback as (res: http.IncomingMessage) => void;
        return req as unknown as http.ClientRequest;
      },
    );
    const controller = new AbortController();
    let factoryCalls = 0;

    try {
      const sending = new NodeAdapter().send(
        makeAdapterRequest('http://example.test/', {
          signal: controller.signal,
          streamResponse: async () => {
            factoryCalls++;
            await new Promise((resolve) => setTimeout(resolve, 20));
            return makeMemoryWritable().stream;
          },
        }),
      );
      await waitUntil(() => respond !== undefined);
      respond?.(res as unknown as http.IncomingMessage);
      if (isFactoryCalled) {
        await waitUntil(() => factoryCalls === 1);
      }
      controller.abort();

      const outcome = await sending.then(
        (response) => response,
        (error: unknown) => error as Error,
      );

      expect((outcome as Error).name).toBe('AbortError');
      expect(factoryCalls).toBe(isFactoryCalled ? 1 : 0);
    } finally {
      requestSpy.mockRestore();
    }
  },
);

test('a sink that emits drain from inside a write that returns false is written to the end', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write('a'.repeat(1000));
    setTimeout(() => res.end('b'.repeat(1000)), 20);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  class SyncDrainSink extends EventEmitter {
    public received = 0;

    public write(
      chunk: Buffer,
      callback?: (error?: Error | null) => void,
    ): boolean {
      this.received += chunk.length;
      callback?.(null);
      this.emit('drain');
      return false;
    }

    public end(callback?: (error?: Error | null) => void): void {
      callback?.(null);
    }

    public destroy(): void {}
  }
  const sink = new SyncDrainSink();

  try {
    const outcome = await Promise.race([
      new NodeAdapter().send(
        makeAdapterRequest(`http://127.0.0.1:${port}/`, {
          streamResponse: () => sink as unknown as WritableLike,
        }),
      ),
      raceSentinel(5_000, 'stalled'),
    ]);

    expect(outcome).not.toBe('stalled');
    expect(sink.received).toBe(2000);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a streamed body the connection cuts short with an upload still running reports the upload failure, as a buffered one does', async () => {
  // The response side hears of the cut first, and the upload's write fails after it: the
  // connection failed on its own, not through this adapter's teardown.
  const parked: Array<(error: Error | null) => void> = [];
  const req = new MockClientRequest((_data, callback) => {
    parked.push((error) => callback?.(error));
    return true;
  });
  const res = Object.assign(
    new MockIncomingMessage(200, { 'content-length': '100' }),
    { complete: false },
  );
  let respond: ((res: http.IncomingMessage) => void) | undefined;
  const requestSpy = spyOn(http, 'request').mockImplementation(
    (_options, callback) => {
      respond = callback as (res: http.IncomingMessage) => void;
      return req as unknown as http.ClientRequest;
    },
  );
  const host = collectHostReports();

  try {
    const sending = new NodeAdapter().send({
      requestURL: 'http://example.test/upload',
      method: 'PUT',
      headers: {},
      body: 'x',
      streamResponse: () => makeMemoryWritable().stream,
    });
    await waitUntil(() => parked.length > 0);
    respond?.(res as unknown as http.IncomingMessage);
    await waitUntil(() => res.listenerCount('aborted') > 0);
    res.emit('data', Buffer.from('part'));
    res.emit('aborted');
    res.emit('close');
    const response = await sending;

    expect(response.status).toBe(200);
    expect(response.isStreamError).toBe(true);

    parked.shift()?.(new Error('write ECONNRESET'));

    expect(await response.requestBodySettled).toBeInstanceOf(Error);
    await new Promise((resolve) => setImmediate(resolve));
    expect(host.reports.length).toBe(1);
  } finally {
    host.stop();
    requestSpy.mockRestore();
  }
});

test('a server status below 100 is answered as a malformed response, as an unreadable one is', async () => {
  // Node's parser reads any three digits, so `099` reaches the adapter as `statusCode: 99`
  // where `abc` fails to parse. Both are a malformed response: a retryable network error
  // with status 0, never an answer the client refuses as the adapter's own.
  const lines = ['HTTP/1.1 099 Odd', 'HTTP/1.1 000 Odd', 'HTTP/1.1 abc Odd'];
  let sends = 0;
  let line = lines[0];
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      sends++;
      socket.end(`${line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as AddressInfo;

  try {
    const client = new HTTPClient({
      adapter: new NodeAdapter(),
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
    });

    for (const statusLine of lines) {
      line = statusLine;
      const response = await client.get(`http://127.0.0.1:${port}/`).send();

      expect({
        line,
        status: response.status,
        isNetworkError: response.isNetworkError,
      }).toEqual({
        line,
        status: 0,
        isNetworkError: true,
      });
    }

    // Each retried once, as a network error on a GET is.
    expect(sends).toBe(6);

    line = lines[0];
    const answer = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${port}/`,
      method: 'GET',
      headers: {},
    });

    expect(answer.isTransportError).toBe(true);
    expect(answer.errorCause?.message).toBe(
      'Server answered with an invalid status code (got 99)',
    );
  } finally {
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  }
});

test('a server status below 100 on a request whose signal reads aborted stays the cancel', async () => {
  // A signal that reads `aborted` without having dispatched `abort` - the case
  // `readIsAborted` exists for - as the server answers `099`.
  const controller = new AbortController();
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      Object.defineProperty(controller.signal, 'aborted', { value: true });
      socket.end(
        'HTTP/1.1 099 Odd\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
    });
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as AddressInfo;

  try {
    const outcome = await new NodeAdapter()
      .send({
        requestURL: `http://127.0.0.1:${port}/`,
        method: 'GET',
        headers: {},
        signal: controller.signal,
      })
      .then(
        (answer) => answer,
        (error: unknown) => error,
      );

    expect((outcome as Error).name).toBe('AbortError');
  } finally {
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  }
});

test('an empty first Location is passed over for the first that is not empty, as browsers follow it', async () => {
  const answers = [
    ['Location: ', 'Location: /second', 'Location: /third'],
    ['Location: ', 'Location: '],
    ['Location: /first', 'Location: /second'],
  ];
  let answer = answers[0];
  const paths: string[] = [];
  const server = net.createServer((socket) => {
    socket.once('data', (data: Buffer) => {
      paths.push(data.toString('latin1').split(' ')[1]);
      socket.end(
        `HTTP/1.1 302 Found\r\n${answer.join('\r\n')}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      );
    });
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as AddressInfo;

  try {
    const locations: unknown[] = [];

    for (const lines of answers) {
      answer = lines;
      const response = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/`,
        method: 'GET',
        headers: {},
      });

      locations.push(response.headers['location']);
    }

    expect(locations).toEqual(['/second', '', '/first']);

    // The client follows it.
    answer = answers[0];
    paths.length = 0;
    await new HTTPClient({
      adapter: new NodeAdapter(),
      followRedirects: true,
      maxRedirects: 1,
    })
      .get(`http://127.0.0.1:${port}/`)
      .send();

    expect(paths).toEqual(['/', '/second']);
  } finally {
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  }
});

test('a server status below 100 mid-upload ends the upload as the transport error, its progress where it stopped', async () => {
  // The server reads no more after the first chunk, so the upload cannot finish past what
  // the socket buffers hold, which is far less than the body.
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('data', () => {
      socket.pause();
      socket.end(
        'HTTP/1.1 099 Odd\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
    });
    socket.on('error', () => {});
  });

  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });

  const { port } = server.address() as AddressInfo;

  try {
    const uploads: number[] = [];
    const answer = await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${port}/`,
      method: 'POST',
      headers: {},
      body: new Uint8Array(32 * 1024 * 1024),
      onUploadProgress: (event) => {
        uploads.push(event.progress);
      },
    });

    expect(answer.isTransportError).toBe(true);

    const settled = await answer.requestBodySettled;

    expect(settled?.message).toBe(
      'Server answered with an invalid status code (got 99)',
    );
    expect(uploads[0]).toBe(0);
    expect(uploads.at(-1)).toBeLessThan(1);
  } finally {
    // Paused, so each would otherwise wait on a close it never reads.
    for (const socket of sockets) {
      socket.destroy();
    }

    await new Promise<void>((done) => {
      server.close(() => done());
    });
  }
});

test('a buffered body sent in one-byte chunks holds about its own size while it arrives, not an object per chunk', async () => {
  // Node emits one Buffer per chunk the server sent; kept one by one, 400,000 of them
  // held over 30 MiB on Bun, where copied into shared blocks they hold a few.
  const count = 400_000;
  const wire = Buffer.from(
    'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n' +
      '1\r\nx\r\n'.repeat(count) +
      '0\r\n\r\n',
  );
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      socket.end(wire);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;

  try {
    Bun.gc(true);
    const usedBefore = process.memoryUsage();
    let heldBytes = Number.NaN;
    const response = await new NodeAdapter().send(
      makeAdapterRequest(`http://127.0.0.1:${String(port)}/`, {
        maxResponseBytes: count,
        onDownloadProgress: (event) => {
          // Measured with every chunk but the last kept, before the join.
          if (event.loaded === count - 1) {
            Bun.gc(true);
            const used = process.memoryUsage();
            heldBytes =
              used.heapUsed +
              used.arrayBuffers -
              (usedBefore.heapUsed + usedBefore.arrayBuffers);
          }
        },
      }),
    );

    expect(response.body?.length).toBe(count);
    expect(heldBytes).toBeLessThan(12 * 1024 * 1024);
  } finally {
    server.close();
  }
});

describe("a client's byte body through NodeAdapter", () => {
  const SIZE = 300_007;
  const digest = (bytes: Uint8Array): string =>
    crypto.createHash('sha256').update(bytes).digest('hex');

  test('is written from the client’s own copy, intact across a retry and a 307 replay', async () => {
    const received: string[] = [];
    let againCalls = 0;
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(digest(Buffer.concat(chunks)));
        if (request.url === '/start') {
          response.writeHead(307, { location: '/again' }).end();
        } else if (++againCalls === 1) {
          response.writeHead(503).end();
        } else {
          response.end('ok');
        }
      });
    });
    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });
    const { port } = server.address() as AddressInfo;
    const body = crypto.randomBytes(SIZE);
    const sent = new Uint8Array(body);
    const from = spyOn(Buffer, 'from');

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${port}`,
        followRedirects: true,
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
      });
      const builder = client.put('/start').body(sent);
      from.mockClear();
      const response = await builder.send();

      expect(response.status).toBe(200);
      expect(received).toEqual([digest(body), digest(body), digest(body)]);
      // Not copied again by the adapter, for any of the three attempts.
      const copies = from.mock.calls.filter(
        ([value]) => value instanceof Uint8Array && value.byteLength === SIZE,
      );
      expect(copies).toHaveLength(0);
    } finally {
      from.mockRestore();
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    }
  });

  test.each([
    ['the body it was handed, returned as it is', false],
    ['bytes of its own it returned', true],
  ])(
    'is not reached by an interceptor in any phase that keeps %s and changes it mid-upload',
    async (_label, isOwnBytesReturned) => {
      const received: string[] = [];
      let againCalls = 0;
      const server = http.createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          received.push(digest(Buffer.concat(chunks)));
          if (request.url === '/start') {
            response.writeHead(307, { location: '/again' }).end();
          } else if (++againCalls === 1) {
            response.writeHead(503).end();
          } else {
            response.end('ok');
          }
        });
      });
      await new Promise<void>((done) => {
        server.listen(0, '127.0.0.1', done);
      });
      const { port } = server.address() as AddressInfo;
      const body = crypto.randomBytes(SIZE);
      const kept: Uint8Array[] = [];
      const phases: string[] = [];
      let progressEvents = 0;

      try {
        const client = new HTTPClient({
          adapter: new NodeAdapter(),
          baseURL: `http://127.0.0.1:${port}`,
          followRedirects: true,
          retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
        });
        client.addRequestInterceptor(
          (request, phase) => {
            phases.push(phase.type);
            const handed = request.body as Uint8Array;
            if (!isOwnBytesReturned) {
              kept.push(handed);
              return request;
            }
            const own = new Uint8Array(handed);
            kept.push(own);
            return { ...request, body: own };
          },
          { phases: ['initial', 'redirect', 'retry'] },
        );
        const response = await client
          .put('/start')
          .body(new Uint8Array(body))
          .onUploadProgress(() => {
            progressEvents++;
            for (const bytes of kept) {
              bytes.fill(0);
            }
          })
          .send();

        expect(response.status).toBe(200);
        expect(phases).toEqual(['initial', 'redirect', 'retry']);
        expect(progressEvents).toBeGreaterThan(3);
        expect(received).toEqual([digest(body), digest(body), digest(body)]);
      } finally {
        await new Promise<void>((done) => {
          server.close(() => done());
        });
      }
    },
  );

  test('is not copied with a stream factory, which the client calls with this undefined', async () => {
    let serverDigest = '';
    const server = http.createServer((request, response) => {
      // Answered before the body is read, so the factory runs while it is written.
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('x');
      const hash = crypto.createHash('sha256');
      request.on('data', (chunk: Buffer) => hash.update(chunk));
      request.on('end', () => {
        serverDigest = hash.digest('hex');
        response.end('y');
      });
    });
    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });
    const { port } = server.address() as AddressInfo;
    const body = crypto.randomBytes(SIZE);
    const receivers: unknown[] = [];
    const from = spyOn(Buffer, 'from');

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${port}`,
      });
      const builder = client
        .put('/')
        .body(new Uint8Array(body))
        .streamResponse(function (this: unknown) {
          receivers.push(this);
          return new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          });
        });
      from.mockClear();
      const response = await builder.send();

      expect(response.status).toBe(200);
      expect(receivers).toEqual([undefined]);
      expect(serverDigest).toBe(digest(body));
      const copies = from.mock.calls.filter(
        ([value]) => value instanceof Uint8Array && value.byteLength === SIZE,
      );
      expect(copies).toHaveLength(0);
    } finally {
      from.mockRestore();
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    }
  });

  test('is marked as the client’s own for NodeAdapter alone, the one adapter that reads the mark', async () => {
    const server = http.createServer((request, response) => {
      request.resume();
      request.on('end', () => response.end('ok'));
    });
    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });
    const { port } = server.address() as AddressInfo;
    const key = Symbol.for('lifecycleion.clientOwnedRequestBody.v1');
    const define = spyOn(Object, 'defineProperty');
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      ((): Promise<Response> =>
        Promise.resolve(new Response('ok'))) as unknown as typeof fetch,
    );
    const marks = (): number =>
      define.mock.calls.filter(([, property]) => property === key).length;

    try {
      const fetchClient = new HTTPClient({
        adapter: new FetchAdapter(),
        baseURL: 'http://example.test',
      });
      define.mockClear();
      await fetchClient
        .put('/')
        .body(Uint8Array.of(1, 2, 3))
        .send();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(marks()).toBe(0);

      fetchSpy.mockRestore();
      const nodeClient = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${port}`,
      });
      define.mockClear();
      await nodeClient
        .put('/')
        .body(Uint8Array.of(1, 2, 3))
        .send();
      expect(marks()).toBe(1);
    } finally {
      define.mockRestore();
      fetchSpy.mockRestore();
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    }
  });

  test('a direct caller whose request is marked with other bytes still has its own copied', async () => {
    const received: string[] = [];
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(digest(Buffer.concat(chunks)));
        response.end('ok');
      });
    });
    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });
    const { port } = server.address() as AddressInfo;
    const body = new Uint8Array(SIZE).fill(1);
    const original = digest(body);
    const request = {
      requestURL: `http://127.0.0.1:${port}/`,
      method: 'PUT',
      headers: {},
      body,
    };
    Object.defineProperty(
      request,
      Symbol.for('lifecycleion.clientOwnedRequestBody.v1'),
      { value: new Uint8Array(SIZE) },
    );

    try {
      const sending = new NodeAdapter().send(request);
      body.fill(2);
      await sending;

      expect(received).toEqual([original]);
    } finally {
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    }
  });
});

describe('NodeAdapter - headers observers see', () => {
  test.each([
    ['times out', 'timeout'],
    ['is cancelled', 'cancel'],
  ])(
    'a request that %s before any response shows its error observer the headers it sent',
    async (_label, ending) => {
      // Reads the request and never answers.
      const server = http.createServer((req) => {
        req.resume();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const { port } = server.address() as AddressInfo;

      try {
        const client = new HTTPClient({
          adapter: new NodeAdapter(),
          baseURL: `http://127.0.0.1:${String(port)}`,
          timeout: ending === 'timeout' ? 100 : 0,
        });
        const observed: Array<Record<string, string | string[]>> = [];
        client.addErrorObserver((_error, request) => {
          observed.push(request.headers);
        });

        const builder = client.post('/x').text('abc');
        if (ending === 'cancel') {
          setTimeout(() => builder.cancel('stop'), 50);
        }
        const response = await builder.send();

        expect(
          ending === 'timeout' ? response.isTimeout : response.isCancelled,
        ).toBe(true);
        expect(observed).toHaveLength(1);
        // NodeAdapter's own framing, which the client's record does not hold.
        expect(observed[0]['content-length']).toBe('3');
        expect(observed[0].host).toBe(`127.0.0.1:${String(port)}`);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  test('a request cancelled from the 0% upload callback, before anything is sent, shows the client headers', async () => {
    let requests = 0;
    const server = http.createServer((req, res) => {
      requests++;
      req.resume();
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${String(port)}`,
      });
      const observed: Array<Record<string, string | string[]>> = [];
      client.addErrorObserver((_error, request) => {
        observed.push(request.headers);
      });

      const builder = client.post('/x').text('abc');
      builder.onUploadProgress(() => {
        builder.cancel('stop');
      });
      const response = await builder.send();

      expect(response.isCancelled).toBe(true);
      expect(observed).toHaveLength(1);
      expect(Object.hasOwn(observed[0], 'host')).toBe(false);
      expect(Object.hasOwn(observed[0], 'content-length')).toBe(false);
      expect(requests).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test.each([
    ['a text body', 'text'],
    ['no body', 'none'],
  ])(
    "a POST with %s, cancelled from its first upload progress past 0%, shows the headers it went out with, or the client's where none of it went out",
    async (_label, body) => {
      const server = http.createServer((req) => {
        req.resume();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const { port } = server.address() as AddressInfo;

      try {
        const client = new HTTPClient({
          adapter: new NodeAdapter(),
          baseURL: `http://127.0.0.1:${String(port)}`,
        });
        const observed: Array<Record<string, string | string[]>> = [];
        client.addErrorObserver((_error, request) => {
          observed.push(request.headers);
        });

        const builder =
          body === 'text' ? client.post('/x').text('abc') : client.post('/x');
        builder.onUploadProgress((event) => {
          if (event.progress > 0) {
            builder.cancel('stop');
          }
        });
        const response = await builder.send();

        expect(response.isCancelled).toBe(true);
        expect(observed).toHaveLength(1);
        if (body === 'text') {
          // Past 0%, a chunk was written, and the headers with it.
          expect(observed[0].host).toBe(`127.0.0.1:${String(port)}`);
          expect(observed[0]['content-length']).toBe('3');
        } else {
          // A bodiless request's only progress past 0% is its 100%, which runs before
          // `req.end()` sends anything: the client's headers alone.
          expect(Object.hasOwn(observed[0], 'host')).toBe(false);
          expect(Object.hasOwn(observed[0], 'content-length')).toBe(false);
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  test('an abort settles, with the headers it was handed, when an instrumented request cannot report its headers', async () => {
    // Headers the adapter set on the request: a bodiless GET frames none.
    const setHeaders: string[] = [];
    const spy = spyOn(http, 'request').mockImplementation(() => {
      // A request that never answers, whose `getHeaders` throws, and which has no
      // `method` of its own: the framing is decided by the adapter's request.
      const req = new EventEmitter();
      const stub = req as unknown as Record<string, unknown>;
      stub.setHeader = (name: string) => {
        setHeaders.push(name);
      };
      stub.getHeaders = () => {
        throw new Error('instrumentation failed');
      };
      stub.destroy = () => {};
      stub.end = () => {};

      return req as unknown as http.ClientRequest;
    });
    const controller = new AbortController();

    try {
      const sending = new NodeAdapter().send({
        requestURL: 'http://example.test/x',
        method: 'GET',
        headers: { 'x-tag': 'a' },
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 10);
      let pendingTimer: ReturnType<typeof setTimeout> | undefined;
      const outcome = (await Promise.race([
        sending.then(
          () => 'resolved',
          (error: unknown) => error,
        ),
        new Promise((resolve) => {
          pendingTimer = setTimeout(() => resolve('pending'), 2000);
        }),
      ])) as Error;
      clearTimeout(pendingTimer);

      expect(outcome.name).toBe('AbortError');
      expect(
        (outcome as unknown as Record<symbol, unknown>)[
          EFFECTIVE_REQUEST_HEADERS_KEY
        ],
      ).toEqual({ 'x-tag': 'a' });
      expect(setHeaders).not.toContain('Content-Length');
    } finally {
      spy.mockRestore();
    }
  });

  test.each([
    ['no body', undefined],
    ['an empty body', ''],
  ])(
    "a POST with %s, cancelled from its 100%% callback, is reported unsent with the client's headers, though its request cannot report its headers",
    async (_label, body) => {
      const setHeaders: Record<string, string> = {};
      const spy = spyOn(http, 'request').mockImplementation(() => {
        // An instrumented request with no `headersSent`, which sends nothing until `end()`.
        const req = new EventEmitter();
        const stub = req as unknown as Record<string, unknown>;
        stub.setHeader = (name: string, value: string) => {
          setHeaders[name.toLowerCase()] = value;
        };
        stub.getHeaders = () => ({ ...setHeaders });
        stub.destroy = () => {};
        stub.end = () => {};

        return req as unknown as http.ClientRequest;
      });
      const controller = new AbortController();
      const dispatches: boolean[] = [];

      try {
        const request: AdapterRequest = {
          requestURL: 'http://example.test/x',
          method: 'POST',
          headers: { 'x-tag': 'a' },
          body,
          signal: controller.signal,
          onUploadProgress: (event) => {
            if (event.progress === 1) {
              controller.abort();
            }
          },
        };
        listenForSendDispatch(request, (isDispatched) => {
          dispatches.push(isDispatched);
        });
        const abortError = (await new NodeAdapter().send(request).then(
          () => undefined,
          (error: unknown) => error,
        )) as Error;

        // Untagged, so the client reports the headers it handed over: none were sent.
        expect(abortError.name).toBe('AbortError');
        expect(
          (abortError as unknown as Record<symbol, unknown>)[
            EFFECTIVE_REQUEST_HEADERS_KEY
          ],
        ).toBeUndefined();
        expect(dispatches).toEqual([true, false]);
      } finally {
        spy.mockRestore();
      }
    },
  );

  test("a form cancelled while its Content-Type is set, before any of it is written, is reported unsent with the client's headers, though its request cannot report its headers", async () => {
    const setHeaders: Record<string, string> = {};
    const controller = new AbortController();
    let writes = 0;
    const spy = spyOn(http, 'request').mockImplementation(() => {
      // An instrumented request with no `headersSent`, whose `setHeader` runs the
      // caller's code.
      const req = new EventEmitter();
      const stub = req as unknown as Record<string, unknown>;
      stub.destroyed = false;
      stub.setHeader = (name: string, value: string) => {
        setHeaders[name.toLowerCase()] = value;
        if (name.toLowerCase() === 'content-type') {
          controller.abort();
        }
      };
      stub.getHeaders = () => ({ ...setHeaders });
      stub.destroy = () => {
        stub.destroyed = true;
      };
      stub.write = (_data: unknown, callback?: () => void) => {
        writes++;
        callback?.();
        return true;
      };
      stub.end = () => {};

      return req as unknown as http.ClientRequest;
    });
    const dispatches: boolean[] = [];

    try {
      const form = new FormData();
      form.append('field', 'value');
      const request: AdapterRequest = {
        requestURL: 'http://example.test/x',
        method: 'POST',
        headers: { 'x-tag': 'a' },
        body: form,
        signal: controller.signal,
      };
      listenForSendDispatch(request, (isDispatched) => {
        dispatches.push(isDispatched);
      });
      const abortError = (await new NodeAdapter().send(request).then(
        () => undefined,
        (error: unknown) => error,
      )) as Error;

      expect(abortError.name).toBe('AbortError');
      expect(
        (abortError as unknown as Record<symbol, unknown>)[
          EFFECTIVE_REQUEST_HEADERS_KEY
        ],
      ).toBeUndefined();
      expect(dispatches).toEqual([true, false]);
      expect(writes).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  test.each([
    ['no body', undefined],
    ['an empty body', ''],
  ])(
    'a POST with %s, cancelled from its 100%% callback with the abort event stopped before its listener, is not sent',
    async (_label, body) => {
      const paths: string[] = [];
      const server = http.createServer((req, res) => {
        paths.push(req.url ?? '');
        req.resume();
        res.end();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const { port } = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${String(port)}`;

      try {
        const controller = new AbortController();
        // Added first, so the adapter's own listener never hears the abort.
        controller.signal.addEventListener('abort', (event) => {
          event.stopImmediatePropagation();
        });
        const outcome = await new NodeAdapter()
          .send({
            requestURL: `${origin}/cancelled`,
            method: 'POST',
            headers: {},
            body,
            signal: controller.signal,
            onUploadProgress: (event) => {
              if (event.progress === 1) {
                controller.abort();
              }
            },
          })
          .then(
            () => 'resolved',
            (error: unknown) => (error as Error).name,
          );
        // A request after it, waited for: one sent before it would have arrived first.
        await new NodeAdapter().send({
          requestURL: `${origin}/after`,
          method: 'GET',
          headers: {},
        });

        expect(outcome).toBe('AbortError');
        expect(paths).toEqual(['/after']);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  /** A native signal. */
  const nativeSignal = (): { signal: AbortSignal; abort: () => void } => {
    const controller = new AbortController();

    return { signal: controller.signal, abort: () => controller.abort() };
  };

  /**
   * A hand-made signal, as a polyfill makes one, whose dispatch stops at a listener that
   * calls `stopImmediatePropagation()`.
   */
  const handMadeSignal = (): { signal: AbortSignal; abort: () => void } => {
    type Listener = (event: { stopImmediatePropagation: () => void }) => void;
    const listeners: Listener[] = [];
    const signal = {
      aborted: false,
      reason: undefined as unknown,
      addEventListener: (_type: string, listener: Listener) => {
        listeners.push(listener);
      },
      removeEventListener: (_type: string, listener: Listener) => {
        const index = listeners.indexOf(listener);
        if (index !== -1) {
          listeners.splice(index, 1);
        }
      },
    };

    return {
      signal: signal as unknown as AbortSignal,
      abort: () => {
        signal.aborted = true;
        signal.reason = new DOMException('aborted', 'AbortError');
        let isStopped = false;
        const event = {
          stopImmediatePropagation: () => {
            isStopped = true;
          },
        };
        for (const listener of [...listeners]) {
          if (isStopped) {
            break;
          }
          listener(event);
        }
      },
    };
  };

  test.each([
    ['a native signal', nativeSignal],
    ['a hand-made signal', handMadeSignal],
  ])(
    'a POST cancelled mid-upload, on %s with the abort event stopped before its listener, writes no more of its body',
    async (_label, makeSignal) => {
      const total = 512 * 1024;
      let received = 0;
      let resolveClosed: () => void = () => {};
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      const server = http.createServer((req, res) => {
        req.on('data', (chunk: Buffer) => {
          received += chunk.length;
        });
        // Answered only once the whole body is in, so an upload the cancel did not stop
        // resolves, and fails the assertions below rather than waiting for an answer.
        req.on('end', () => {
          res.end();
        });
        req.on('close', resolveClosed);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const { port } = server.address() as AddressInfo;

      try {
        let loadedAtCancel: number | undefined;
        const { signal, abort } = makeSignal();
        // Added first, so the request's own listener never hears the abort.
        signal.addEventListener('abort', (event) => {
          event.stopImmediatePropagation();
        });
        const outcome = await new NodeAdapter()
          .send({
            requestURL: `http://127.0.0.1:${String(port)}/upload`,
            method: 'POST',
            headers: {},
            body: new Uint8Array(total),
            signal,
            onUploadProgress: (event) => {
              if (event.progress > 0 && loadedAtCancel === undefined) {
                loadedAtCancel = event.loaded;
                abort();
              }
            },
          })
          .then(
            () => 'resolved',
            (error: unknown) => (error as Error).name,
          );
        await closed;

        // One chunk is written at a time, its progress reported once it is accepted: none
        // is written after the cancel.
        expect(received).toBeLessThanOrEqual(loadedAtCancel as number);
        expect(loadedAtCancel).toBeLessThan(total);
        expect(outcome).toBe('AbortError');
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  // Each cancelled at a write's progress: the file part's head (the second write, after
  // the boundary), the last before its file is opened, or its first chunk (the third),
  // after which the file's next read never answers.
  test.each([
    [
      'from its progress callback before its file is opened',
      (abort: () => void) => abort(),
      2,
    ],
    [
      'from a microtask its progress callback queued before its file is opened',
      (abort: () => void) => queueMicrotask(abort),
      2,
    ],
    [
      "from a microtask its progress callback queued after its file's first chunk",
      (abort: () => void) => queueMicrotask(abort),
      3,
    ],
  ])(
    'a form cancelled %s, on a hand-made signal with the abort event stopped, is not left waiting on its file',
    async (_label, cancel, cancelAtWrite) => {
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.end();
        });
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const { port } = server.address() as AddressInfo;
      // A file that yields one chunk, and whose next read never answers.
      const streamSpy = spyOn(Blob.prototype, 'stream').mockImplementation(
        () =>
          new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
              controller.enqueue(new Uint8Array(4));
            },
          }),
      );

      try {
        const { signal, abort } = handMadeSignal();
        signal.addEventListener('abort', (event) => {
          event.stopImmediatePropagation();
        });
        const form = new FormData();
        form.append('upload', new File(['datadata'], 'a.txt'));
        let writesReported = 0;
        const sending = new NodeAdapter()
          .send({
            requestURL: `http://127.0.0.1:${String(port)}/upload`,
            method: 'POST',
            headers: {},
            body: form,
            signal,
            onUploadProgress: (event) => {
              if (event.loaded > 0 && ++writesReported === cancelAtWrite) {
                cancel(abort);
              }
            },
          })
          .then(
            () => 'resolved',
            (error: unknown) => (error as Error).name,
          );
        const outcome = await Promise.race([
          sending,
          new Promise<string>((resolve) =>
            setTimeout(() => resolve('pending'), 2000),
          ),
        ]);

        expect(outcome).toBe('AbortError');
        // Opened only where the cancel came after its first chunk.
        expect(streamSpy).toHaveBeenCalledTimes(cancelAtWrite === 2 ? 0 : 1);
      } finally {
        streamSpy.mockRestore();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  test('a form cancelled by its source-wait listener, on a hand-made signal with the abort event stopped, does not read its file', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    let reads = 0;
    // A file whose read never answers, counting the reads asked of it.
    const streamSpy = spyOn(Blob.prototype, 'stream').mockImplementation(
      () =>
        new ReadableStream<Uint8Array<ArrayBuffer>>(
          {
            pull() {
              reads++;
              return new Promise<void>(() => {});
            },
          },
          // Pulled only for a read, not to fill a queue ahead of one.
          { highWaterMark: 0 },
        ),
    );

    try {
      const { signal, abort } = handMadeSignal();
      signal.addEventListener('abort', (event) => {
        event.stopImmediatePropagation();
      });
      const form = new FormData();
      form.append('upload', new File(['data'], 'a.txt'));
      const request: AdapterRequest = {
        requestURL: `http://127.0.0.1:${String(port)}/upload`,
        method: 'POST',
        headers: {},
        body: form,
        signal,
      };
      const waits: boolean[] = [];
      listenForUploadSourceWait(request, (isWaiting) => {
        waits.push(isWaiting);
        if (isWaiting) {
          abort();
        }
      });
      const sending = new NodeAdapter().send(request).then(
        () => 'resolved',
        (error: unknown) => (error as Error).name,
      );
      const outcome = await Promise.race([
        sending,
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('pending'), 2000),
        ),
      ]);

      expect(outcome).toBe('AbortError');
      // The wait it announced is ended, and no read was asked for.
      expect(waits).toEqual([true, false]);
      expect(reads).toBe(0);
    } finally {
      streamSpy.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("a bodiless request shows its response observer the Content-Length Node's http sends", async () => {
    const received: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      received.push(req.headers['content-length']);
      req.resume();
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;

    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        baseURL: `http://127.0.0.1:${String(port)}`,
      });
      const observed: Array<Record<string, string | string[]>> = [];
      client.addResponseObserver((_response, request) => {
        observed.push(request.headers);
      });

      await client.post('/x').send();
      await client.patch('/x').send();
      await client.request('PURGE', '/x').send();
      await client.get('/x').send();
      await client.delete('/x').send();

      expect(received).toEqual(['0', '0', '0', undefined, undefined]);
      expect(
        observed.map((headers) => headers['content-length'] as unknown),
      ).toEqual(received);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test.each([
  [
    'empty bytes',
    { crl: Buffer.alloc(0) },
    'holds no -----BEGIN X509 CRL----- block',
  ],
  [
    'a certificate as bytes',
    {
      crl: Buffer.from(
        '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      ),
    },
    'content outside any complete -----BEGIN/END X509 CRL----- block',
  ],
  ['DER bytes', { crl: Buffer.from([0x30, 0x82, 1, 2]) }, 'DER is not read'],
  [
    'mtls given as an array',
    { mtls: ['cert', 'key'] },
    'NodeAdapter mtls must be an object with cert and key (got an array)',
  ],
] as const)(
  'a NodeAdapter config with %s is refused in words that fit it',
  (_label, config, message) => {
    expect(() => new NodeAdapter(config as never)).toThrow(message);
  },
);
