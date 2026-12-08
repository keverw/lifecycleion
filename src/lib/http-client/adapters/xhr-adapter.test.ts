import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import vm from 'node:vm';
import * as binaryView from '../../internal/binary-view';
import { XHRAdapter } from './xhr-adapter';
import type { AdapterRequest } from '../types';
import { materializeRequestHeaders } from '../internal/header-utils';
import {
  NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG,
  RESPONSE_STREAM_ABORT_FLAG,
  STREAM_ABORT_HEADERS_KEY,
  STREAM_ABORT_STATUS_KEY,
  XHR_BROWSER_TIMEOUT_FLAG,
} from '../consts';
import { HTTPClient } from '../http-client';
import { errorText } from '../test-helpers/error-text';

// ---------------------------------------------------------------------------
// Fake XMLHttpRequest
// ---------------------------------------------------------------------------

interface ProgressEventLike {
  loaded: number;
  total: number;
  lengthComputable: boolean;
}

class FakeXHRUpload {
  private handlers: Record<string, Array<(e: ProgressEventLike) => void>> = {};

  public addEventListener(
    type: string,
    handler: (e: ProgressEventLike) => void,
  ) {
    if (!this.handlers[type]) {
      this.handlers[type] = [];
    }
    this.handlers[type].push(handler);
  }

  public dispatch(type: string, event: ProgressEventLike) {
    for (const h of this.handlers[type] ?? []) {
      h(event);
    }
  }
}

class FakeXHR {
  public static instances: FakeXHR[] = [];

  public responseType: XMLHttpRequestResponseType = '';
  public timeout = 0;
  public status = 0;
  public response: unknown = new ArrayBuffer(0);
  public responseURL = '';

  public readonly upload = new FakeXHRUpload();

  // Captured call data
  public openArgs: { method: string; url: string } | null = null;
  public readonly requestHeaders: Record<string, string[]> = {};
  public sentBody: XMLHttpRequestBodyInit | null = null;
  public abortCalled = false;
  public readyState = 0;
  public getAllResponseHeadersResult = '';

  private handlers: Record<string, Array<(e: unknown) => void>> = {};

  constructor() {
    FakeXHR.instances.push(this);
  }

  public open(method: string, url: string) {
    this.openArgs = { method, url };
  }

  public setRequestHeader(name: string, value: string) {
    const lower = name.toLowerCase();
    if (!this.requestHeaders[lower]) {
      this.requestHeaders[lower] = [];
    }
    this.requestHeaders[lower].push(value);
  }

  public addEventListener(type: string, handler: (e: unknown) => void) {
    if (!this.handlers[type]) {
      this.handlers[type] = [];
    }
    this.handlers[type].push(handler);
  }

  public send(body?: XMLHttpRequestBodyInit | null) {
    this.sentBody = body ?? null;
  }

  public abort() {
    this.abortCalled = true;
  }

  public getAllResponseHeaders(): string {
    return this.getAllResponseHeadersResult;
  }

  public getResponseHeader(name: string): string | null {
    for (const line of this.getAllResponseHeadersResult.split('\r\n')) {
      const colon = line.indexOf(':');
      if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === name) {
        return line.slice(colon + 1).trim();
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Simulation helpers — called by tests to drive event flow
  // ---------------------------------------------------------------------------

  public simulateLoad() {
    for (const h of this.handlers['load'] ?? []) {
      h(new Event('load'));
    }
  }

  public simulateError() {
    for (const h of this.handlers['error'] ?? []) {
      h(new Event('error'));
    }
  }

  /** The headers arriving: `readyState` 2, with the status and headers to read. */
  public simulateHeadersReceived(status: number, headers = '') {
    this.readyState = 2;
    this.status = status;
    this.getAllResponseHeadersResult = headers;
    for (const h of this.handlers['readystatechange'] ?? []) {
      h(new Event('readystatechange'));
    }
  }

  /**
   * A network failure as the XHR standard runs it: the state set to done with the status
   * and headers reset, that change reported, then the failure itself.
   */
  public simulateNetworkFailure(type: 'error' | 'timeout') {
    this.readyState = 4;
    this.status = 0;
    this.getAllResponseHeadersResult = '';
    for (const h of this.handlers['readystatechange'] ?? []) {
      h(new Event('readystatechange'));
    }
    for (const h of this.handlers[type] ?? []) {
      h(new Event(type));
    }
  }

  public simulateTimeout() {
    for (const h of this.handlers['timeout'] ?? []) {
      h(new Event('timeout'));
    }
  }

  public simulateAbort() {
    for (const h of this.handlers['abort'] ?? []) {
      h(new Event('abort'));
    }
  }

  public simulateUploadProgress(loaded: number, total: number) {
    this.upload.dispatch('progress', {
      loaded,
      total,
      lengthComputable: total > 0,
    });
  }

  public simulateUploadLoad() {
    this.upload.dispatch('load', {
      loaded: 0,
      total: 0,
      lengthComputable: false,
    });
  }

  public simulateDownloadProgress(loaded: number, total: number) {
    this.dispatchDownloadProgress({
      loaded,
      total,
      lengthComputable: total > 0,
    });
  }

  public dispatchDownloadProgress(event: {
    loaded: number;
    total: number;
    lengthComputable: boolean;
  }) {
    for (const h of this.handlers['progress'] ?? []) {
      h(event);
    }
  }
}

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------

const originalXHR = (globalThis as Record<string, unknown>).XMLHttpRequest;

let lastXHR: FakeXHR;

beforeEach(() => {
  FakeXHR.instances = [];

  (globalThis as Record<string, unknown>).XMLHttpRequest = class extends (
    FakeXHR
  ) {
    constructor() {
      super();
      const currentXHR = FakeXHR.instances[FakeXHR.instances.length - 1];
      if (!currentXHR) {
        throw new Error('FakeXHR instance was not initialized');
      }
      lastXHR = currentXHR;
    }
  };
});

afterEach(() => {
  if (originalXHR === undefined) {
    delete (globalThis as Record<string, unknown>).XMLHttpRequest;
  } else {
    (globalThis as Record<string, unknown>).XMLHttpRequest = originalXHR;
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textBody(text: string): ArrayBuffer {
  // Explicitly copy into a fresh ArrayBuffer so instanceof ArrayBuffer is
  // reliable in Bun — TextEncoder can return a Buffer-backed Uint8Array whose
  // .buffer is the pooled SharedArrayBuffer, which would fail the check.
  const encoded = new TextEncoder().encode(text);
  const buf = new ArrayBuffer(encoded.byteLength);
  new Uint8Array(buf).set(encoded);
  return buf;
}

/** Runs `fn` with the global `key` set to `value`, and restores it after. */
async function withGlobal<T>(
  key: string,
  value: unknown,
  fn: () => Promise<T>,
): Promise<T> {
  const scope = globalThis as Record<string, unknown>;
  const didHaveKey = Object.hasOwn(scope, key);
  const originalValue = scope[key];
  scope[key] = value;

  try {
    return await fn();
  } finally {
    if (didHaveKey) {
      scope[key] = originalValue;
    } else {
      delete scope[key];
    }
  }
}

/**
 * Runs `fn` on a page at `origin`, as a page's or worker's global has it - its `origin`
 * and a `location` there - and restores both after.
 */
async function withPageOrigin<T>(
  origin: string,
  fn: () => Promise<T>,
): Promise<T> {
  return await withGlobal(
    'location',
    { href: `${origin}/`, origin },
    async () => await withGlobal('origin', origin, fn),
  );
}

/**
 * Sends a `GET` under a 1,000-byte limit, reports 1,001 bytes of a body with no
 * `Content-Encoding`, then loads 1,000 - whether the adapter stopped it on the way in
 * shows in `abortCalled`.
 */
async function sendPastLimitWithoutCoding(
  requestURL: string,
  responseURL = '',
): Promise<{
  abortCalled: boolean;
  streamErrorCode: string | undefined;
  wasRedirectDetected: boolean | undefined;
}> {
  const promise = new XHRAdapter().send({
    requestURL,
    method: 'GET',
    headers: {},
    maxResponseBytes: 1000,
  });

  const xhr = lastXHR;
  xhr.readyState = 3;
  xhr.status = 200;
  xhr.responseURL = responseURL;
  xhr.getAllResponseHeadersResult = 'content-type: text/plain\r\n';
  xhr.simulateDownloadProgress(1001, 0);
  xhr.response = textBody('x'.repeat(1000));
  xhr.simulateLoad();
  const response = await promise;

  return {
    abortCalled: xhr.abortCalled,
    streamErrorCode: response.streamErrorCode,
    wasRedirectDetected: response.wasRedirectDetected,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('XHRAdapter', () => {
  test('the headers an XHR shows at load are the ones answered, the earlier ones kept if that read fails', async () => {
    for (const atLoad of ['more', 'throws'] as const) {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
      });
      const xhr = lastXHR;
      // The URL it answered from shown, so its `Set-Cookie` is reported.
      xhr.responseURL = 'https://api.test/x';

      xhr.simulateHeadersReceived(200, 'content-type: text/plain\r\n');
      if (atLoad === 'more') {
        xhr.getAllResponseHeadersResult =
          'content-type: text/plain\r\nset-cookie: a=b\r\n';
      } else {
        xhr.getAllResponseHeaders = () => {
          throw new Error('headers unreadable');
        };
      }
      xhr.response = textBody('ok');
      xhr.simulateLoad();
      const answer = await promise;

      expect(answer.status).toBe(200);
      expect(answer.headers).toEqual(
        atLoad === 'more'
          ? { 'content-type': 'text/plain', 'set-cookie': ['a=b'] }
          : { 'content-type': 'text/plain' },
      );
    }
  });

  test('a form driven straight at the adapter is handed to the XHR with each file under the last segment of its name', async () => {
    const form = new FormData();
    form.append('nested', new File(['csv'], 'reports/2024/q1.csv'));
    form.append('note', 'text');
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/upload',
      method: 'POST',
      headers: {},
      body: form,
    });

    const sent = lastXHR.sentBody as FormData;
    expect(
      await new Response(sent)
        .text()
        .then((text) => text.includes('filename="q1.csv"')),
    ).toBe(true);
    expect(sent.get('note')).toBe('text');
    expect((form.get('nested') as File).name).toBe('reports/2024/q1.csv');
    lastXHR.status = 204;
    lastXHR.simulateLoad();
    expect((await promise).status).toBe(204);
  });

  test('a file the 0% upload callback adds to a form is handed to the XHR under the last segment of its name', async () => {
    const form = new FormData();
    form.append('note', 'text');
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/upload',
      method: 'POST',
      headers: {},
      body: form,
      onUploadProgress: (event) => {
        if (event.progress === 0) {
          form.append('late', new File(['csv'], 'reports/late.csv'));
        }
      },
    });

    const text = await new Response(lastXHR.sentBody as FormData).text();
    expect(text).toContain('name="late"; filename="late.csv"');
    expect(text).not.toContain('reports/');
    lastXHR.status = 204;
    lastXHR.simulateLoad();
    expect((await promise).status).toBe(204);
  });

  test('a cancel while the form is prepared for the XHR is not sent', async () => {
    const controller = new AbortController();
    const form = new FormData();
    form.append('upload', new File(['x'], 'x.txt'));
    // eslint-disable-next-line @typescript-eslint/unbound-method -- restored below
    const entries = FormData.prototype.entries;
    // Reading the entries - as preparing the form does, last - cancels the request.
    FormData.prototype.entries = function (this: FormData) {
      controller.abort();
      return entries.call(this);
    } as typeof entries;

    let rejection: unknown;
    try {
      await new XHRAdapter()
        .send({
          requestURL: 'https://api.test/upload',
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
    expect(lastXHR.sentBody).toBeNull();
  });

  test.each([
    ['', false],
    [', with an earlier listener stopping the abort event', true],
  ])(
    'a cancel made while the form is prepared for the XHR is reported, though preparing it then throws%s',
    async (_label, isEventStopped) => {
      const controller = new AbortController();
      if (isEventStopped) {
        controller.signal.addEventListener('abort', (event) => {
          event.stopImmediatePropagation();
        });
      }
      const form = new FormData();
      form.append('upload', new File(['x'], 'x.txt'));
      // eslint-disable-next-line @typescript-eslint/unbound-method -- restored below
      const entries = FormData.prototype.entries;
      FormData.prototype.entries = function (this: FormData) {
        controller.abort();
        throw new Error('entries unreadable');
      } as typeof entries;

      let rejection: unknown;
      try {
        await new XHRAdapter()
          .send({
            requestURL: 'https://api.test/upload',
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
      expect(lastXHR.sentBody).toBeNull();
    },
  );

  test("a React Native form, whose FormData has no has(), is handed to the XHR as it is, its caller's Content-Type dropped", async () => {
    const originalFormData = globalThis.FormData;
    // React Native's FormData holds only append, getAll and getParts.
    class MethodlessFormData {
      public append(): void {}
    }
    (globalThis as Record<string, unknown>).FormData = MethodlessFormData;
    try {
      const form = new MethodlessFormData();
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/upload',
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data' },
        body: form as unknown as FormData,
      });

      expect(lastXHR.sentBody).toBe(form as unknown as XMLHttpRequestBodyInit);
      expect(lastXHR.requestHeaders['content-type']).toBeUndefined();
      lastXHR.status = 204;
      lastXHR.simulateLoad();
      expect((await promise).status).toBe(204);

      // Anything else is still refused there.
      const refusal = await new XHRAdapter()
        .send({
          requestURL: 'https://api.test/upload',
          method: 'POST',
          headers: {},
          body: { a: 1 } as never,
        })
        .then(
          () => undefined,
          (error: unknown) => error as Error,
        );
      expect(refusal).toBeInstanceOf(TypeError);
    } finally {
      globalThis.FormData = originalFormData;
    }
  });

  test('getType returns xhr', () => {
    expect(new XHRAdapter().getType()).toBe('xhr');
  });

  test('opens XHR with correct method and URL', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('{}');
    lastXHR.simulateLoad();

    await promise;

    expect(lastXHR.openArgs).toEqual({
      method: 'POST',
      url: 'https://api.test/data',
    });
  });

  test('in a browser page, a redirect to another spelling of the URL is detected, as the browser reports its own', async () => {
    const response = await withPageOrigin('https://app.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/a%7Eb',
        method: 'GET',
        headers: {},
      });

      lastXHR.status = 200;
      lastXHR.responseURL = 'https://api.test/a~b';
      lastXHR.simulateLoad();
      return await promise;
    });

    expect(response.status).toBe(0);
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://api.test/a~b');
  });

  test('a redirect that only adds an empty query is detected', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/resource',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/resource?';
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.status).toBe(0);
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://api.test/resource?');
  });

  test('a status no server may send ends the send where it is first read', async () => {
    // An XHR outside a browser may report one; the other adapters answer it the same way.
    // Ended before the headers or body are read or a download reported, the XHR stopped.
    for (const [status, at] of [
      [99, 'headers'],
      [50, 'load'],
      [1000, 'load'],
    ] as const) {
      const downloads: number[] = [];
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/odd',
        method: 'GET',
        headers: {},
        onDownloadProgress: (event) => {
          downloads.push(event.progress);
        },
      });

      if (at === 'headers') {
        lastXHR.simulateHeadersReceived(status, 'set-cookie: a=b\r\n');
      } else {
        lastXHR.status = status;
        lastXHR.getAllResponseHeadersResult = 'set-cookie: a=b\r\n';
        lastXHR.response = textBody('ok');
        lastXHR.simulateLoad();
      }

      const answer = await promise;

      expect(answer.status).toBe(0);
      expect(answer.isTransportError).toBe(true);
      expect(answer.headers).toEqual({});
      expect(answer.errorCause?.message).toBe(
        `Server answered with an invalid status code (got ${status})`,
      );
      expect(downloads).toEqual([]);
      expect(lastXHR.abortCalled).toBe(true);
    }

    // The server answered, so the upload ended, as with any answer.
    for (const at of ['headers', 'load'] as const) {
      const uploads: number[] = [];
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/odd',
        method: 'POST',
        headers: {},
        body: 'abc',
        onUploadProgress: (event) => {
          uploads.push(event.progress);
        },
      });

      if (at === 'headers') {
        lastXHR.simulateHeadersReceived(99);
      } else {
        lastXHR.status = 99;
        lastXHR.simulateLoad();
      }

      expect((await promise).isTransportError).toBe(true);
      expect(uploads).toEqual([0, 1]);
    }

    // A send the caller cancelled stays the cancel.
    const controller = new AbortController();
    const cancelled = new XHRAdapter().send({
      requestURL: 'https://api.test/odd',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });
    lastXHR.abort = () => {
      lastXHR.abortCalled = true;
    };
    lastXHR.status = 99;
    lastXHR.readyState = 4;
    Object.defineProperty(controller.signal, 'aborted', { value: true });
    lastXHR.simulateLoad();

    const failure = await cancelled.then(
      () => null,
      (error: unknown) => error,
    );
    expect((failure as Error | null)?.name).toBe('AbortError');
  });

  test('a cancel that reads a status no server may send stops the XHR once', async () => {
    const controller = new AbortController();
    const cancelled = new XHRAdapter().send({
      requestURL: 'https://api.test/odd',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });
    let aborts = 0;
    // A shim's `abort()` that fires no event, and an answer it shows only to a read.
    lastXHR.abort = () => {
      aborts++;
    };
    lastXHR.readyState = 2;
    lastXHR.status = 99;
    controller.abort();

    const failure = await cancelled.then(
      () => null,
      (error: unknown) => error,
    );

    expect((failure as Error | null)?.name).toBe('AbortError');
    expect(aborts).toBe(1);
  });

  test('a status no server may send, first read past the limit by an XHR that shows no state, ends the send the same way', async () => {
    // An XHR outside a browser that reports progress while its state still reads as
    // before the headers: the answer is first read past the limit, and held to the rule.
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/odd',
      method: 'GET',
      headers: {},
      maxResponseBytes: 1000,
    });

    lastXHR.readyState = 1;
    lastXHR.status = 99;
    lastXHR.getAllResponseHeadersResult = 'content-type: text/plain\r\n';
    lastXHR.simulateDownloadProgress(1001, 0);

    const answer = await promise;

    expect(answer.status).toBe(0);
    expect(answer.isTransportError).toBe(true);
    expect(answer.headers).toEqual({});
    expect(answer.errorCause?.message).toBe(
      'Server answered with an invalid status code (got 99)',
    );
    expect(lastXHR.abortCalled).toBe(true);
  });

  test('a redirect the browser followed is the redirect whatever status the page it led to reads', async () => {
    // Read at the headers, first past the limit by an XHR that shows no state, and on load.
    for (const at of ['headers', 'progress', 'load'] as const) {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
        maxResponseBytes: 1000,
      });

      lastXHR.responseURL = 'https://api.test/elsewhere';

      if (at === 'headers') {
        lastXHR.simulateHeadersReceived(99);
      } else if (at === 'progress') {
        lastXHR.readyState = 1;
        lastXHR.status = 99;
        lastXHR.simulateDownloadProgress(1001, 0);
      } else {
        lastXHR.status = 99;
        lastXHR.response = textBody('');
        lastXHR.simulateLoad();
      }

      const response = await promise;

      expect({
        at,
        wasRedirectDetected: response.wasRedirectDetected,
        isTransportError: response.isTransportError,
      }).toEqual({
        at,
        wasRedirectDetected: true,
        isTransportError: undefined,
      });
    }
  });

  test('sets responseType to arraybuffer', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    expect(lastXHR.responseType).toBe('arraybuffer');
  });

  test('sets XHR timeout to 0 (timeout managed via abort signal)', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    expect(lastXHR.timeout).toBe(0);
  });

  test('sets scalar request headers', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: { authorization: 'Bearer token', 'x-custom': 'value' },
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    expect(lastXHR.requestHeaders['authorization']).toEqual(['Bearer token']);
    expect(lastXHR.requestHeaders['x-custom']).toEqual(['value']);
  });

  test("a form body goes out with XHR's own multipart Content-Type, not a caller's", async () => {
    const form = new FormData();
    form.append('a', '1');
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/upload',
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data', 'x-kept': 'yes' },
      body: form,
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;

    expect(lastXHR.requestHeaders['content-type']).toBeUndefined();
    expect(lastXHR.requestHeaders['x-kept']).toEqual(['yes']);
  });

  test('materializes array headers with multiple setRequestHeader calls', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: { accept: ['application/json', 'text/plain'] },
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    // XHR combines multiple calls for the same key with ", "
    expect(lastXHR.requestHeaders['accept']).toEqual([
      'application/json',
      'text/plain',
    ]);
  });

  test('joins a repeated cookie header with "; " as the other adapters do', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: { cookie: ['a=1', 'b=2'] },
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    expect(lastXHR.requestHeaders['cookie']).toEqual(['a=1; b=2']);
  });

  test('a Cookie given under two spellings is set once, joined with "; "', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: { Cookie: 'a=1', cookie: ['b=2', 'c=3'] },
    });

    expect(lastXHR.requestHeaders['cookie']).toEqual(['a=1; b=2; c=3']);
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;
  });

  test('an empty Cookie part is left out', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: { Cookie: [], cookie: 'b=2' },
    });

    expect(lastXHR.requestHeaders['cookie']).toEqual(['b=2']);
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;
  });

  test('the Cookie header is the one NodeAdapter sends', async () => {
    for (const headers of [
      { Cookie: [], cookie: 'b=2' },
      { cookie: ['a=1', ''] },
      { Cookie: '', cookie: 'b=2' },
      { Cookie: 'a=1', cookie: ['b=2', 'c=3'], accept: ['x', 'y'] },
    ] as Array<Record<string, string | string[]>>) {
      const expected = Object.entries(materializeRequestHeaders(headers)).find(
        ([name]) => name.toLowerCase() === 'cookie',
      )?.[1];
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers,
      });

      expect(lastXHR.requestHeaders['cookie'] as string[] | undefined).toEqual(
        expected === undefined ? undefined : [expected],
      );
      lastXHR.status = 200;
      lastXHR.response = textBody('ok');
      lastXHR.simulateLoad();
      await promise;
    }
  });

  test('a 205 is bodiless, as in the other adapters', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/reset',
      method: 'POST',
      headers: {},
      maxResponseBytes: 1,
    });

    lastXHR.status = 205;
    lastXHR.response = textBody('stray');
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.body).toBeNull();
    expect(response.streamErrorCode).toBeUndefined();
  });

  test('text handed back over the limit is refused before it is encoded', async () => {
    const encode = spyOn(TextEncoder.prototype, 'encode');
    try {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/big',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
      });

      // An XHR outside a browser that hands back text, `responseType` aside.
      lastXHR.status = 200;
      // Two UTF-16 code units, under the limit; six UTF-8 bytes, over it.
      lastXHR.response = '日本';
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.streamErrorCode).toBe('response_too_large');
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  test('the final upload event is sent before an oversized answer is refused', async () => {
    const uploads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/big',
      method: 'GET',
      headers: {},
      maxResponseBytes: 1,
      onUploadProgress: (event) => {
        uploads.push(event.progress);
      },
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('too large');
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.streamErrorCode).toBe('response_too_large');
    expect(uploads.at(-1)).toBe(1);
  });

  test('an abort still stops the transfer when reading the answer throws', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/x',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });
    void promise.catch(() => {});
    lastXHR.readyState = 3;
    lastXHR.status = 200;
    lastXHR.getAllResponseHeaders = () => {
      throw new Error('no headers here');
    };

    const reports: unknown[] = [];
    const onError = (event: Event): void => {
      reports.push(event);
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);
    try {
      controller.abort();
      await Promise.resolve();
    } finally {
      globalThis.removeEventListener('error', onError);
    }

    expect(lastXHR.abortCalled).toBe(true);
    expect(reports).toHaveLength(0);
  });

  test('an XHR constructor that throws is refused as non-retryable', async () => {
    const original = globalThis.XMLHttpRequest;
    (globalThis as any).XMLHttpRequest = class {
      constructor() {
        throw new Error('no XHR here');
      }
    };

    try {
      const failure = await new XHRAdapter()
        .send({ requestURL: 'https://api.test/x', method: 'GET', headers: {} })
        .catch((error: unknown) => error);

      expect(errorText(failure)).toContain('no XHR here');
      expect((failure as any)[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(
        true,
      );
    } finally {
      globalThis.XMLHttpRequest = original;
    }
  });

  test('an addEventListener that throws is refused as non-retryable and takes the abort listener off the signal', async () => {
    const original = globalThis.XMLHttpRequest;
    (globalThis as any).XMLHttpRequest = class extends FakeXHR {
      public override addEventListener(
        type: string,
        handler: (event: unknown) => void,
      ) {
        if (type === 'load') {
          throw new Error('no load event');
        }
        super.addEventListener(type, handler);
      }
    };
    const { signal } = new AbortController();
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((type: string, listener: any, options: any) => {
      added.push(listener);
      add(type, listener, options);
    }) as never;
    signal.removeEventListener = ((type: string, listener: any) => {
      removed.push(listener);
      remove(type, listener);
    }) as never;

    try {
      const failure = await new XHRAdapter()
        .send({
          requestURL: 'https://api.test/x',
          method: 'GET',
          headers: {},
          signal,
        })
        .catch((error: unknown) => error);

      expect(errorText(failure)).toContain('no load event');
      expect((failure as any)[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(
        true,
      );
      expect(added.length).toBe(1);
      expect(removed).toEqual(added);
    } finally {
      globalThis.XMLHttpRequest = original;
    }
  });

  test('a response an XHR handed over as text is read as UTF-8 bytes and held to the limit', async () => {
    const send = (maxResponseBytes: number) => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/text',
        method: 'GET',
        headers: {},
        maxResponseBytes,
      });
      lastXHR.status = 200;
      lastXHR.response = 'héllo';
      lastXHR.simulateLoad();
      return promise;
    };

    const response = await send(100);
    expect(response.isStreamError).toBeUndefined();
    expect(new TextDecoder().decode(response.body ?? undefined)).toBe('héllo');

    expect((await send(5)).streamErrorCode).toBe('response_too_large');
  });

  test.each([[undefined], [null], [{ length: 3 }]])(
    'a response body of %p fails as a stream error with the real status, not as no body',
    async (body) => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/odd',
        method: 'GET',
        headers: {},
      });
      lastXHR.status = 200;
      lastXHR.getAllResponseHeadersResult = 'content-type: text/plain\r\n';
      lastXHR.response = body;
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('text/plain');
      expect(response.body).toBeNull();
      expect(response.isStreamError).toBe(true);
      expect(response.streamErrorCode).toBe('stream_response_error');
      expect(response.errorCause).toBeInstanceOf(TypeError);
    },
  );

  test.each([
    ['a Uint8Array, as happy-dom answers', () => new Uint8Array([104, 105])],
    [
      'a view into a larger buffer, as a pooled Buffer is',
      () => new Uint8Array([0, 104, 105, 0]).subarray(1, 3),
    ],
    [
      'a DataView',
      () => new DataView(new Uint8Array([0, 104, 105]).buffer, 1, 2),
    ],
    [
      "another realm's Uint8Array",
      () =>
        vm.runInNewContext(
          'new Uint8Array([104, 105])',
        ) as Uint8Array<ArrayBuffer>,
    ],
  ])(
    'a response handed over as %s is read as a copy of its bytes',
    async (_label, makeView) => {
      const view = makeView();
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/view',
        method: 'GET',
        headers: {},
      });
      lastXHR.status = 200;
      lastXHR.response = view;
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.isStreamError).toBeUndefined();
      expect(response.body).toBeInstanceOf(Uint8Array);
      expect([...(response.body ?? [])]).toEqual([104, 105]);
      // Its own buffer, holding the body's bytes alone, not the view's.
      expect(response.body?.buffer).not.toBe(view.buffer);
      expect(response.body?.buffer.byteLength).toBe(2);
    },
  );

  test.each([
    [
      'a SharedArrayBuffer',
      () => {
        const buffer = new SharedArrayBuffer(2);
        new Uint8Array(buffer).set([104, 105]);
        return buffer;
      },
    ],
    [
      'a resizable ArrayBuffer',
      () => {
        const buffer = new ArrayBuffer(2, { maxByteLength: 8 });
        new Uint8Array(buffer).set([104, 105]);
        return buffer;
      },
    ],
  ])(
    'a response handed over as %s is copied, so later writes and resizes leave it alone',
    async (_label, makeBuffer) => {
      const buffer = makeBuffer();
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/buffer',
        method: 'GET',
        headers: {},
      });
      lastXHR.status = 200;
      lastXHR.response = buffer;
      lastXHR.simulateLoad();
      const response = await promise;

      new Uint8Array(buffer).fill(0);
      if (buffer instanceof ArrayBuffer) {
        (buffer as ArrayBuffer & { resize(length: number): void }).resize(0);
      }

      expect([...(response.body ?? [])]).toEqual([104, 105]);
    },
  );

  test.each([
    [
      'a typed array past the end of its shrunk buffer',
      () => {
        const buffer = new ArrayBuffer(8, { maxByteLength: 8 });
        const view = new Uint8Array(buffer, 0, 4);
        (buffer as ArrayBuffer & { resize(length: number): void }).resize(2);
        return view;
      },
    ],
    [
      'a typed array over a detached buffer',
      () => {
        const view = new Uint8Array(4);
        structuredClone(view.buffer, { transfer: [view.buffer] });
        return view;
      },
    ],
    [
      'a detached ArrayBuffer',
      () => {
        const buffer = new ArrayBuffer(4);
        structuredClone(buffer, { transfer: [buffer] });
        return buffer;
      },
    ],
  ])(
    'a response handed over as %s is a stream error, not an empty body',
    async (_label, makeResponse) => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/buffer',
        method: 'GET',
        headers: {},
      });
      lastXHR.status = 200;
      lastXHR.response = makeResponse();
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.status).toBe(200);
      expect(response.streamErrorCode).toBe('stream_response_error');
    },
  );

  test('a response handed over as an empty ArrayBuffer is an empty body', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/buffer',
      method: 'GET',
      headers: {},
    });
    lastXHR.status = 200;
    lastXHR.response = new ArrayBuffer(0);
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.streamErrorCode).toBeUndefined();
    expect(response.body?.length).toBe(0);
  });

  test('a growable SharedArrayBuffer that grows after it is measured is copied at the size that passed maxResponseBytes', async () => {
    // The TypeScript lib in use does not declare growable shared buffers.
    const GrowableSharedArrayBuffer = SharedArrayBuffer as unknown as new (
      length: number,
      options: { maxByteLength: number },
    ) => SharedArrayBuffer & { grow(length: number): void };
    const buffer = new GrowableSharedArrayBuffer(4, { maxByteLength: 8 });
    new Uint8Array(buffer).set([1, 2, 3, 4]);
    // Grown just before the copy, as another thread could grow it.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its receiver below
    const original = Uint8Array.prototype.slice;
    const slice = spyOn(Uint8Array.prototype, 'slice');
    slice.mockImplementation(function (
      this: Uint8Array,
      ...args: [number?, number?]
    ) {
      if (buffer.byteLength === 4) {
        buffer.grow(8);
        new Uint8Array(buffer).fill(9, 4);
      }
      return Reflect.apply(original, this, args);
    });
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/buffer',
      method: 'GET',
      headers: {},
      maxResponseBytes: 4,
    });
    lastXHR.status = 200;
    lastXHR.response = buffer;
    lastXHR.simulateLoad();
    let response;
    try {
      response = await promise;
    } finally {
      slice.mockRestore();
    }

    expect(buffer.byteLength).toBe(8);
    expect(response.isStreamError).toBeUndefined();
    expect([...(response.body ?? [])]).toEqual([1, 2, 3, 4]);
  });

  test('a view over a growable SharedArrayBuffer that grows after it is measured is copied at the size that passed maxResponseBytes', async () => {
    // The TypeScript lib in use does not declare growable shared buffers.
    const GrowableSharedArrayBuffer = SharedArrayBuffer as unknown as new (
      length: number,
      options: { maxByteLength: number },
    ) => SharedArrayBuffer & { grow(length: number): void };
    const buffer = new GrowableSharedArrayBuffer(4, { maxByteLength: 8 });
    const view = new Uint8Array(buffer);
    view.set([1, 2, 3, 4]);
    // Grown just after it is measured, as another thread could grow it.
    const original = binaryView.readBinaryByteLength;
    const measure = spyOn(binaryView, 'readBinaryByteLength');
    measure.mockImplementation((value: object) => {
      const byteLength = original(value);
      if (value === view && buffer.byteLength === 4) {
        buffer.grow(8);
        new Uint8Array(buffer).fill(9, 4);
      }
      return byteLength;
    });
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/view',
      method: 'GET',
      headers: {},
      maxResponseBytes: 4,
    });
    lastXHR.status = 200;
    lastXHR.response = view;
    lastXHR.simulateLoad();
    let response;
    try {
      response = await promise;
    } finally {
      measure.mockRestore();
    }

    expect(buffer.byteLength).toBe(8);
    expect(response.isStreamError).toBeUndefined();
    expect([...(response.body ?? [])]).toEqual([1, 2, 3, 4]);
  });

  test('a fixed ArrayBuffer response is read in place, not copied', async () => {
    const buffer = new Uint8Array([104, 105]).buffer;
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/buffer',
      method: 'GET',
      headers: {},
    });
    lastXHR.status = 200;
    lastXHR.response = buffer;
    lastXHR.simulateLoad();

    expect((await promise).body?.buffer).toBe(buffer);
  });

  test('a view past maxResponseBytes is refused without being copied', async () => {
    const view = new Uint8Array(64);
    const slice = spyOn(Uint8Array.prototype, 'slice');
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/view',
      method: 'GET',
      headers: {},
      maxResponseBytes: 8,
    });
    lastXHR.status = 200;
    lastXHR.response = view;
    lastXHR.simulateLoad();
    let response;
    let copies: number;
    try {
      response = await promise;
    } finally {
      copies = slice.mock.calls.length;
      slice.mockRestore();
    }

    expect(response.streamErrorCode).toBe('response_too_large');
    expect(copies).toBe(0);
  });

  test('an XHR with no response reads the body from responseText, held to the limit', async () => {
    const send = (maxResponseBytes: number) => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/text',
        method: 'GET',
        headers: {},
        maxResponseBytes,
      });
      lastXHR.status = 200;
      lastXHR.response = undefined;
      Object.defineProperty(lastXHR, 'responseText', { value: 'héllo' });
      lastXHR.simulateLoad();
      return promise;
    };

    const response = await send(100);
    expect(response.isStreamError).toBeUndefined();
    expect(new TextDecoder().decode(response.body ?? undefined)).toBe('héllo');

    expect((await send(5)).streamErrorCode).toBe('response_too_large');
  });

  test('a response or responseText getter that throws is a stream error with the real status', async () => {
    for (const member of ['response', 'responseText']) {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/text',
        method: 'GET',
        headers: {},
      });
      lastXHR.status = 200;
      lastXHR.getAllResponseHeadersResult = 'x-note: a\r\n';
      lastXHR.response = undefined;
      Object.defineProperty(lastXHR, member, {
        get(): never {
          throw new Error('shim boom');
        },
      });
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.status).toBe(200);
      expect(response.headers['x-note']).toBe('a');
      expect(response.streamErrorCode).toBe('stream_response_error');
    }
  });

  test('responseText is not read where the response is null, as a browser reads none', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/text',
      method: 'GET',
      headers: {},
    });
    lastXHR.status = 200;
    lastXHR.response = null;
    let didReadText = false;
    Object.defineProperty(lastXHR, 'responseText', {
      get() {
        didReadText = true;
        return 'unused';
      },
    });
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.streamErrorCode).toBe('stream_response_error');
    expect(didReadText).toBe(false);
  });

  test('a bodiless answer does not read the response, whatever it holds', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/none',
      method: 'GET',
      headers: {},
    });
    lastXHR.status = 204;
    lastXHR.response = undefined;
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.isStreamError).toBeUndefined();
    expect(response.body).toBeNull();
  });

  test('a 205 that carries bytes is answered bodiless, its bytes neither measured nor reported', async () => {
    const downloads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/reset',
      method: 'GET',
      headers: {},
      maxResponseBytes: 10,
      onDownloadProgress: (event) => {
        downloads.push(event.loaded);
      },
    });

    lastXHR.status = 205;
    lastXHR.getAllResponseHeadersResult = 'content-encoding: identity\r\n';
    lastXHR.simulateDownloadProgress(100, 100);
    lastXHR.response = textBody('x'.repeat(100));
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.status).toBe(205);
    expect(response.streamErrorCode).toBeUndefined();
    expect(response.body).toBeNull();
    expect(downloads.every((loaded) => loaded === 0)).toBe(true);
  });

  for (const isAnsweredAtHeaders of [true, false]) {
    test(`a 205 whose bytes pass the limit is answered at once, not held whole (${isAnsweredAtHeaders ? 'read at its headers' : 'first read past the limit'})`, async () => {
      const downloads: number[] = [];
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/reset',
        method: 'GET',
        headers: {},
        maxResponseBytes: 10,
        onDownloadProgress: (event) => {
          downloads.push(event.loaded);
        },
      });

      if (isAnsweredAtHeaders) {
        lastXHR.simulateHeadersReceived(205, 'content-encoding: identity\r\n');
      } else {
        lastXHR.status = 205;
        lastXHR.getAllResponseHeadersResult = 'content-encoding: identity\r\n';
      }
      // No `load`: an XHR that keeps the bytes would hold them all before it fires.
      lastXHR.simulateDownloadProgress(100, 1000);
      const response = await promise;

      expect(response.status).toBe(205);
      expect(response.streamErrorCode).toBeUndefined();
      expect(response.body).toBeNull();
      expect(downloads).toEqual([0]);
      expect(lastXHR.abortCalled).toBe(true);
    });
  }

  for (const isStoppedEarly of [true, false]) {
    test(`a cancel from a 205's final download callback is ignored, as on load (${isStoppedEarly ? 'bytes past the limit' : 'bytes within it'})`, async () => {
      const controller = new AbortController();
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/reset',
        method: 'GET',
        headers: {},
        maxResponseBytes: 10,
        signal: controller.signal,
        onDownloadProgress: (event) => {
          if (event.progress === 1) {
            controller.abort();
          }
        },
      });

      lastXHR.simulateHeadersReceived(205, 'content-encoding: identity\r\n');

      if (isStoppedEarly) {
        lastXHR.simulateDownloadProgress(50, 50);
      } else {
        lastXHR.simulateDownloadProgress(5, 5);
        lastXHR.response = textBody('x'.repeat(5));
        lastXHR.simulateLoad();
      }

      const response = await promise;

      expect(response.status).toBe(205);
      expect(response.body).toBeNull();
    });
  }

  test('an answer stopped by the size limit before the XHR shows its URL reports no Set-Cookie', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
      maxResponseBytes: 10,
    });

    // A shim that shows the URL it ended at only by `load`: none yet.
    lastXHR.simulateHeadersReceived(
      200,
      'content-encoding: identity\r\nset-cookie: sid=other-site\r\nx-kept: 1\r\n',
    );
    lastXHR.simulateDownloadProgress(50, 50);
    const response = await promise;

    expect(response.streamErrorCode).toBe('response_too_large');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.headers['x-kept']).toBe('1');
  });

  for (const { name, shownURL, isRedirect } of [
    {
      name: 'its own URL keeps its Set-Cookie',
      shownURL: 'https://api.test/start',
      isRedirect: false,
    },
    {
      name: 'a URL it was redirected to is that redirect',
      shownURL: 'https://other.test/end',
      isRedirect: true,
    },
    {
      name: 'no URL still reports no Set-Cookie',
      shownURL: '',
      isRedirect: false,
    },
  ]) {
    test(`a declared too-large answer whose XHR shows ${name} once the headers event has run`, async () => {
      const downloads: number[] = [];
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
        maxResponseBytes: 10,
        onDownloadProgress: (event) => downloads.push(event.loaded),
      });

      // React Native's order: the headers' state change is dispatched, then `responseURL`
      // is set, in the same task.
      lastXHR.simulateHeadersReceived(
        200,
        'content-length: 50\r\ncontent-encoding: identity\r\nset-cookie: sid=1\r\n',
      );
      lastXHR.responseURL = shownURL;
      // In the same task, before the refusal: not reported, as no progress past the
      // limit is for a body refused at once.
      lastXHR.simulateDownloadProgress(20, 50);
      const response = await promise;

      expect(downloads).not.toContain(20);
      if (isRedirect) {
        expect(response.status).toBe(0);
        expect(response.wasRedirectDetected).toBe(true);
        expect(response.detectedRedirectURL).toBe(shownURL);
      } else {
        expect(response.streamErrorCode).toBe('response_too_large');
        if (shownURL === '') {
          expect(response.headers['set-cookie']).toBeUndefined();
        } else {
          expect(response.headers['set-cookie']).toEqual(['sid=1']);
        }
      }
    });
  }

  for (const loaded of [Number.POSITIVE_INFINITY, Number.NaN, 1.5e300]) {
    test(`a progress count of ${loaded}, no count of bytes, does not refuse a body within the limit`, async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
      });

      lastXHR.responseURL = 'https://api.test/data';
      lastXHR.simulateHeadersReceived(200, 'content-encoding: identity\r\n');
      lastXHR.simulateDownloadProgress(loaded, 1);
      expect(lastXHR.abortCalled).toBe(false);

      lastXHR.readyState = 4;
      lastXHR.response = new Uint8Array([1]).buffer;
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.status).toBe(200);
      expect(response.streamErrorCode).toBeUndefined();
    });
  }

  test('a 205 whose progress count is no count of bytes is not answered early', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      maxResponseBytes: 4,
    });

    lastXHR.responseURL = 'https://api.test/data';
    lastXHR.simulateHeadersReceived(205);
    lastXHR.simulateDownloadProgress(Number.POSITIVE_INFINITY, 1);
    expect(lastXHR.abortCalled).toBe(false);

    lastXHR.readyState = 4;
    lastXHR.simulateLoad();
    expect((await promise).status).toBe(205);
  });

  test('a 205 past the limit is answered early without reading the progress total', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      maxResponseBytes: 4,
    });

    lastXHR.responseURL = 'https://api.test/data';
    lastXHR.simulateHeadersReceived(205);
    lastXHR.dispatchDownloadProgress({
      loaded: 10,
      get total(): number {
        throw new Error('total unreadable');
      },
      get lengthComputable(): boolean {
        throw new Error('lengthComputable unreadable');
      },
    });
    const response = await promise;

    expect(response.status).toBe(205);
    expect(response.body).toBeNull();
  });

  const throwingLoaded = {
    get loaded(): number {
      throw new Error('loaded unreadable');
    },
    total: 0,
    lengthComputable: false,
  };

  test('a download progress count read once: one that reads undefined, then throws, is skipped', async () => {
    const downloads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onDownloadProgress: (event) => downloads.push(event.loaded),
    });

    lastXHR.responseURL = 'https://api.test/data';
    lastXHR.simulateHeadersReceived(200);
    let reads = 0;
    lastXHR.dispatchDownloadProgress({
      get loaded(): number {
        reads++;
        if (reads > 1) {
          throw new Error('loaded read twice');
        }
        return undefined as unknown as number;
      },
      total: 0,
      lengthComputable: false,
    });

    lastXHR.readyState = 4;
    lastXHR.response = new Uint8Array([1]).buffer;
    lastXHR.simulateLoad();
    const response = await promise;

    expect(reads).toBe(1);
    expect(response.status).toBe(200);
    expect(response.isTransportError).toBeUndefined();
    expect(downloads).toEqual([1]);
  });

  test('a redirect first shown by a progress event whose loaded throws is the redirect', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
    });

    // A shim that reports no change of state: the answer is read first by progress.
    lastXHR.readyState = 2;
    lastXHR.status = 200;
    lastXHR.responseURL = 'https://other.test/end';
    lastXHR.dispatchDownloadProgress(throwingLoaded);
    const response = await promise;

    expect(response.status).toBe(0);
    expect(response.wasRedirectDetected).toBe(true);
  });

  test('a declared too-large answer first read by a progress event whose loaded throws is refused as too large', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      maxResponseBytes: 10,
    });

    lastXHR.readyState = 2;
    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/data';
    lastXHR.getAllResponseHeadersResult =
      'content-length: 50\r\ncontent-encoding: identity\r\n';
    lastXHR.dispatchDownloadProgress(throwingLoaded);
    const response = await promise;

    expect(response.streamErrorCode).toBe('response_too_large');
  });

  test('a declared too-large answer first read from a progress event reports no progress past the limit', async () => {
    const downloads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
      maxResponseBytes: 10,
      onDownloadProgress: (event) => downloads.push(event.loaded),
    });

    // A shim that reports no change of state: the headers are read first by progress.
    lastXHR.readyState = 2;
    lastXHR.status = 200;
    lastXHR.getAllResponseHeadersResult =
      'content-length: 50\r\ncontent-encoding: identity\r\n';
    lastXHR.simulateDownloadProgress(20, 50);
    const response = await promise;

    expect(response.streamErrorCode).toBe('response_too_large');
    expect(downloads).not.toContain(20);
  });

  test('a cancel before the XHR shows its URL carries out no Set-Cookie on the abort', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });

    lastXHR.simulateHeadersReceived(200, 'set-cookie: sid=other-site\r\n');
    controller.abort();

    let failure: unknown;
    try {
      await promise;
    } catch (error) {
      failure = error;
    }

    const headers = (failure as Record<PropertyKey, unknown>)[
      STREAM_ABORT_HEADERS_KEY
    ] as Record<string, unknown> | undefined;
    expect(headers).toBeDefined();
    expect(headers?.['set-cookie']).toBeUndefined();
  });

  test('a network error after the headers, before the XHR shows its URL, reports no Set-Cookie', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
    });

    lastXHR.simulateHeadersReceived(200, 'set-cookie: sid=other-site\r\n');
    lastXHR.simulateError();
    const response = await promise;

    expect(response.streamErrorCode).toBe('stream_response_error');
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  test.each(
    (['error', 'timeout', 'abort', 'cancel'] as const).flatMap((failure) => [
      [failure, false] as const,
      [failure, true] as const,
    ]),
  )(
    'a redirect the XHR shows only late ends a send that fails by %s as that redirect (no headers read first: %p)',
    async (failure, isWithoutHeaders) => {
      const controller = new AbortController();
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
        signal: controller.signal,
      });

      // Read with no URL, then shown before the failure - or, from an XHR that fires no
      // event before it, shown with no answer read at all.
      if (!isWithoutHeaders) {
        lastXHR.simulateHeadersReceived(200, 'set-cookie: sid=other-site\r\n');
      }
      lastXHR.responseURL = 'https://other.test/landing';
      if (failure === 'error') {
        lastXHR.simulateError();
      } else if (failure === 'timeout') {
        lastXHR.simulateTimeout();
      } else if (failure === 'abort') {
        lastXHR.simulateAbort();
      } else {
        controller.abort();
      }

      const answer = await promise;

      expect(answer.status).toBe(0);
      expect(answer.wasRedirectDetected).toBe(true);
      expect(answer.detectedRedirectURL).toBe('https://other.test/landing');
    },
  );

  test('a cancel once the XHR shows a URL it was redirected to carries out no Set-Cookie', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });

    lastXHR.simulateHeadersReceived(200, 'set-cookie: sid=other-site\r\n');
    lastXHR.responseURL = 'https://other.test/landing';
    controller.abort();

    // Ended as the redirect it shows, which carries no headers of the page it led to.
    const answer = await promise;
    expect(answer.wasRedirectDetected).toBe(true);
    expect(answer.headers['set-cookie']).toBeUndefined();
  });

  test('an answer at load from an XHR that shows no URL reports no Set-Cookie, and keeps it once the URL shown is the one requested', async () => {
    for (const [shownURL, expected] of [
      ['', undefined],
      ['https://api.test/start', ['sid=1']],
    ] as Array<[string, string[] | undefined]>) {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
      });

      lastXHR.simulateHeadersReceived(
        200,
        'set-cookie: sid=1\r\nx-kept: 1\r\n',
      );
      lastXHR.responseURL = shownURL;
      lastXHR.response = textBody('ok');
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.status).toBe(200);
      expect(response.headers['x-kept']).toBe('1');
      expect(response.headers['set-cookie'] as unknown).toEqual(expected);
    }
  });

  test("a shim's progress event whose counts are no byte counts reports none of them", async () => {
    const downloads: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];
    const uploads: Array<{ loaded: number; total: number; progress: number }> =
      [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'hello',
      onUploadProgress: (event) => {
        uploads.push(event);
      },
      onDownloadProgress: (event) => {
        downloads.push(event);
      },
    });

    lastXHR.upload.dispatch('progress', {
      loaded: Number.NaN,
      total: 5,
      lengthComputable: true,
    });
    lastXHR.upload.dispatch('progress', {
      loaded: 2,
      total: Number.NaN,
      lengthComputable: true,
    });
    lastXHR.status = 200;
    for (const event of [
      { loaded: Number.NaN, total: 10, lengthComputable: true },
      { loaded: -1, total: 10, lengthComputable: true },
      { loaded: 4, total: -1, lengthComputable: true },
    ]) {
      lastXHR.dispatchDownloadProgress(event);
    }
    lastXHR.response = textBody('0123456789');
    lastXHR.simulateLoad();
    await promise;

    // After the 0% event every send starts with.
    expect(uploads[1]).toEqual({ loaded: 2, total: 2, progress: -1 });
    expect(uploads.at(-1)?.progress).toBe(1);
    expect(downloads[0]).toEqual({ loaded: 4, total: 4, progress: -1 });
    for (const event of [...uploads, ...downloads]) {
      expect(Number.isSafeInteger(event.loaded)).toBe(true);
      expect(Number.isSafeInteger(event.total)).toBe(true);
    }
  });

  test('a body refused mid-download still ends with the final upload event', async () => {
    const uploads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/big',
      method: 'GET',
      headers: {},
      maxResponseBytes: 10,
      onUploadProgress: (event) => {
        uploads.push(event.progress);
      },
    });

    lastXHR.status = 200;
    // Known to carry no coding, so its bytes are the body's own.
    lastXHR.getAllResponseHeadersResult = 'content-encoding: identity\r\n';
    lastXHR.simulateDownloadProgress(5000, 5000);
    const response = await promise;

    expect(response.streamErrorCode).toBe('response_too_large');
    expect(uploads.at(-1)).toBe(1);
  });

  test('a mid-download refusal keeps the answer an upload callback cancels over', async () => {
    const controller = new AbortController();
    const uploads: Array<{ loaded: number; progress: number }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/big',
      method: 'POST',
      headers: {},
      body: 'hello',
      signal: controller.signal,
      maxResponseBytes: 10,
      onUploadProgress: (event) => {
        uploads.push({ loaded: event.loaded, progress: event.progress });
        if (event.progress === 1) {
          controller.abort();
        }
      },
    });
    // `abort()` resets an XHR, as a browser's does.
    lastXHR.abort = function (this: FakeXHR) {
      this.abortCalled = true;
      this.status = 0;
      this.getAllResponseHeadersResult = '';
    };

    lastXHR.status = 200;
    lastXHR.getAllResponseHeadersResult =
      'x-kept: yes\r\ncontent-encoding: identity\r\n';
    lastXHR.simulateDownloadProgress(5000, 5000);
    const outcome = (await promise.catch((error: unknown) => error)) as Record<
      PropertyKey,
      unknown
    >;

    // The cancel ends the send, over the answer read for the refusal, though this XHR
    // showed that answer to no change of state.
    expect(outcome.name).toBe('AbortError');
    expect(outcome[STREAM_ABORT_STATUS_KEY]).toBe(200);
    expect(
      (outcome[STREAM_ABORT_HEADERS_KEY] as Record<string, string>)['x-kept'],
    ).toBe('yes');
    expect(lastXHR.abortCalled).toBe(true);
    // The body's own size, the browser having reported none.
    expect(uploads.at(-1)).toEqual({ loaded: 5, progress: 1 });
  });

  test("a browser-followed redirect reports the body's own upload size", async () => {
    const uploads: Array<{ loaded: number; progress: number }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'POST',
      headers: {},
      body: 'hello',
      onUploadProgress: (event) => {
        uploads.push({ loaded: event.loaded, progress: event.progress });
      },
    });

    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/elsewhere';
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;

    expect(uploads.at(-1)).toEqual({ loaded: 5, progress: 1 });
  });

  test('the final upload event never reports more bytes than its total', async () => {
    const uploads: Array<{ loaded: number; total: number; progress: number }> =
      [];
    const body = new FormData();
    body.append('field', 'value');
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/form',
      method: 'POST',
      headers: {},
      body,
      onUploadProgress: (event) => {
        uploads.push({
          loaded: event.loaded,
          total: event.total,
          progress: event.progress,
        });
      },
    });

    // Bytes reported, but no total, and no `upload.load` after them.
    lastXHR.simulateUploadProgress(500, 0);
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;

    expect(uploads.at(-1)).toEqual({ loaded: 500, total: 500, progress: 1 });
  });

  test('the final upload event reports a total the browser gave without bytes as sent', async () => {
    const uploads: Array<{ loaded: number; total: number }> = [];
    const body = new FormData();
    body.append('field', 'value');
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/form',
      method: 'POST',
      headers: {},
      body,
      onUploadProgress: (event) => {
        uploads.push({ loaded: event.loaded, total: event.total });
      },
    });

    lastXHR.simulateUploadProgress(0, 1200);
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;

    expect(uploads.at(-1)).toEqual({ loaded: 1200, total: 1200 });
  });

  test('an upload whose last throttled progress event fell short ends at its total', async () => {
    const uploads: Array<{ loaded: number; total: number; progress: number }> =
      [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/upload',
      method: 'POST',
      headers: {},
      body: new Uint8Array(10_000),
      onUploadProgress: (event) => {
        uploads.push({
          loaded: event.loaded,
          total: event.total,
          progress: event.progress,
        });
      },
    });

    // Sent whole, but the last event the browser let through said 9,000, and
    // `upload.load` never fired.
    lastXHR.simulateUploadProgress(9000, 10_000);
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;

    expect(uploads.at(-1)).toEqual({
      loaded: 10_000,
      total: 10_000,
      progress: 1,
    });
  });

  test('a browser-followed redirect ends its download at 0 bytes, as no body is handed over', async () => {
    const downloads: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
      onDownloadProgress: (event) => {
        downloads.push(event);
      },
    });

    // The runtime's count is of the page it followed to.
    lastXHR.simulateDownloadProgress(4000, 5000);
    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/elsewhere';
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.wasRedirectDetected).toBe(true);
    expect(downloads.at(-1)).toEqual({ loaded: 0, total: 0, progress: 1 });
  });

  test('an unset header value is not sent as "null", and a Headers is refused', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/x',
      method: 'GET',
      headers: {
        'x-kept': 'yes',
        'x-unset': null as unknown as string,
      },
    });
    expect(lastXHR.requestHeaders).toEqual({ 'x-kept': ['yes'] });
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;

    const refused = await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: new Headers({
          authorization: 'Bearer x',
        }) as unknown as Record<string, string>,
      })
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(refused?.message).toContain('must be a plain object');
  });

  test('upload progress of unknown length reports the bytes sent as its total', async () => {
    const uploads: Array<{ loaded: number; total: number; progress: number }> =
      [];
    const body = new FormData();
    body.append('field', 'value');
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/form',
      method: 'POST',
      headers: {},
      body,
      onUploadProgress: (event) => {
        uploads.push({
          loaded: event.loaded,
          total: event.total,
          progress: event.progress,
        });
      },
    });

    lastXHR.simulateUploadProgress(5000, 0);
    expect(uploads.at(-1)).toEqual({ loaded: 5000, total: 5000, progress: -1 });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;
  });

  test('a polyfill reporting a computable length of 0 gets progress -1, not NaN', async () => {
    const uploads: Array<{ loaded: number; total: number; progress: number }> =
      [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/form',
      method: 'POST',
      headers: {},
      body: 'hello',
      onUploadProgress: (event) => {
        uploads.push({
          loaded: event.loaded,
          total: event.total,
          progress: event.progress,
        });
      },
    });

    lastXHR.upload.dispatch('progress', {
      loaded: 3,
      total: 0,
      lengthComputable: true,
    });
    expect(uploads.at(-1)).toEqual({ loaded: 3, total: 3, progress: -1 });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;
  });

  test('a signal whose aborted or addEventListener throws is refused as non-retryable', async () => {
    const signals = [
      {
        get aborted(): boolean {
          throw new Error('aborted getter failed');
        },
        addEventListener() {},
        removeEventListener() {},
      },
      {
        aborted: false,
        addEventListener() {
          throw new Error('addEventListener failed');
        },
        removeEventListener() {},
      },
    ];

    for (const signal of signals) {
      const outcome = await new XHRAdapter()
        .send({
          requestURL: 'https://api.test/x',
          method: 'GET',
          headers: {},
          signal: signal as unknown as AbortSignal,
        })
        .then(
          () => undefined,
          (error: unknown) => error as Record<PropertyKey, unknown>,
        );

      expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    }
  });

  test('a send the XHR refuses is non-retryable and takes its abort listener off the signal, and a body refused first adds none', async () => {
    let added = 0;
    let removed = 0;
    const signal = {
      aborted: false,
      addEventListener() {
        added++;
      },
      removeEventListener() {
        removed++;
      },
    };
    // eslint-disable-next-line @typescript-eslint/unbound-method -- put back as it was, below
    const originalSend = FakeXHR.prototype.send;
    FakeXHR.prototype.send = () => {
      throw new DOMException('refused', 'InvalidStateError');
    };

    try {
      const outcome = await new XHRAdapter()
        .send({
          requestURL: 'https://api.test/x',
          method: 'POST',
          headers: {},
          body: 'hello',
          signal: signal as unknown as AbortSignal,
        })
        .then(
          () => undefined,
          (error: unknown) => error as Record<PropertyKey, unknown>,
        );

      expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
      expect(added).toBe(1);
      expect(removed).toBe(1);

      // A body this adapter does not send - one the XHR would convert, by a `toString`
      // that throws - is refused before the listener goes on, so there is none to take off.
      const unconvertible = await new XHRAdapter()
        .send({
          requestURL: 'https://api.test/x',
          method: 'POST',
          headers: {},
          body: {
            toString() {
              throw new Error('body unconvertible');
            },
          } as unknown as string,
          signal: signal as unknown as AbortSignal,
        })
        .then(
          () => undefined,
          (error: unknown) => error as Record<PropertyKey, unknown>,
        );

      expect(unconvertible?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
      expect(unconvertible?.message).toBe(
        'XHRAdapter sends a string, Uint8Array or FormData body; serialize other bodies first',
      );
      expect(added).toBe(1);
      expect(removed).toBe(1);
    } finally {
      FakeXHR.prototype.send = originalSend;
    }
  });

  test('a compressed body is not refused by its encoded bytes on the way in', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/x',
      method: 'GET',
      headers: {},
      maxResponseBytes: 1000,
    });

    // An incompressible body is a little larger gzipped than decoded.
    lastXHR.readyState = 3;
    lastXHR.status = 200;
    lastXHR.getAllResponseHeadersResult =
      'content-type: text/plain\r\ncontent-encoding: gzip\r\n';
    lastXHR.simulateDownloadProgress(1020, 0);
    lastXHR.response = new TextEncoder().encode('x'.repeat(990)).buffer;
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.isStreamError).toBeUndefined();
    expect(response.status).toBe(200);
  });

  test('a body whose coding is hidden is not refused by its encoded bytes', async () => {
    const response = await withPageOrigin('https://app.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://other.test/x',
        method: 'GET',
        headers: {},
        maxResponseBytes: 1000,
      });

      // Cross-origin, `Content-Encoding` not exposed: a few bytes over encoded, within
      // the limit decoded.
      lastXHR.readyState = 3;
      lastXHR.status = 200;
      lastXHR.getAllResponseHeadersResult = 'content-type: text/plain\r\n';
      lastXHR.simulateDownloadProgress(1020, 0);
      lastXHR.response = new TextEncoder().encode('x'.repeat(1000)).buffer;
      lastXHR.simulateLoad();
      return await promise;
    });

    expect(response.isStreamError).toBeUndefined();
    expect(response.status).toBe(200);
  });

  test('a 3xx the XHR hands over unfollowed is reported as a redirect, as FetchAdapter reports one', async () => {
    const cases: Array<
      [
        string,
        {
          wasRedirectDetected: boolean;
          detectedRedirectURL: string | undefined;
        },
      ]
    > = [
      [
        'location: /next\r\n',
        {
          wasRedirectDetected: true,
          detectedRedirectURL: 'https://api.test/next',
        },
      ],
      ['', { wasRedirectDetected: true, detectedRedirectURL: undefined }],
    ];

    for (const [rawHeaders, expected] of cases) {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
      });

      lastXHR.status = 301;
      lastXHR.responseURL = 'https://api.test/start';
      lastXHR.getAllResponseHeadersResult = rawHeaders;
      lastXHR.response = textBody('');
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.status).toBe(301);
      expect({
        wasRedirectDetected: response.wasRedirectDetected,
        detectedRedirectURL: response.detectedRedirectURL,
      }).toEqual(expected);
    }
  });

  test('a Location on one line is kept whole, as it may be one field; on lines of their own, the first is kept', async () => {
    for (const [rawHeaders, location, detected] of [
      ['location: /a, /b\r\n', '/a, /b', 'https://api.test/a,%20/b'],
      ['location: /a\r\nLocation: /b\r\n', '/a', 'https://api.test/a'],
    ]) {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
      });

      lastXHR.status = 302;
      lastXHR.responseURL = 'https://api.test/start';
      lastXHR.getAllResponseHeadersResult = rawHeaders;
      lastXHR.response = textBody('');
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.headers.location).toBe(location);
      expect(response.detectedRedirectURL).toBe(detected);
    }
  });

  test('a single-value header on lines of its own keeps its first line, and another is joined', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/busy',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 503;
    lastXHR.responseURL = 'https://api.test/busy';
    lastXHR.getAllResponseHeadersResult =
      'retry-after: Wed Oct 21 07:28:00 2026\r\nRetry-After: soon\r\nx-note: a\r\nx-note: b\r\n';
    lastXHR.response = textBody('');
    lastXHR.simulateLoad();
    const response = await promise;

    // Joined, the asctime date and `soon` would read as no date at all.
    expect(response.headers['retry-after']).toBe('Wed Oct 21 07:28:00 2026');
    expect(response.headers['x-note']).toBe('a, b');
  });

  test('a response Cookie on lines of its own is joined with "; ", as the shared normalizer joins one', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/echo',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/echo';
    lastXHR.getAllResponseHeadersResult = 'cookie: a=1\r\nCookie: b=2\r\n';
    lastXHR.response = textBody('');
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.headers.cookie).toBe('a=1; b=2');
  });

  test('a Location on lines of its own keeps its first line whole, as no XHR joined it', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 302;
    lastXHR.responseURL = 'https://api.test/start';
    lastXHR.getAllResponseHeadersResult =
      'location: /login?next=/a, /b\r\nlocation: /other\r\n';
    lastXHR.response = textBody('');
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.headers.location).toBe('/login?next=/a, /b');
    expect(response.detectedRedirectURL).toBe(
      'https://api.test/login?next=/a,%20/b',
    );
  });

  test('an empty Location line is passed over for the first that is not empty, as browsers follow it', async () => {
    const located: unknown[] = [];

    for (const lines of [
      'location: \r\nlocation: /b\r\nlocation: /c\r\n',
      'location: \r\nlocation: \r\n',
    ]) {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
      });

      lastXHR.status = 302;
      lastXHR.responseURL = 'https://api.test/start';
      lastXHR.getAllResponseHeadersResult = lines;
      lastXHR.response = textBody('');
      lastXHR.simulateLoad();
      located.push((await promise).headers.location);
    }

    expect(located).toEqual(['/b', '']);
  });

  test('a Location on one line is kept whole, a raw `, ` or empty repeat in it included; only the whitespace around it is trimmed', async () => {
    const located: unknown[] = [];

    for (const lines of [
      'location: /files/Project, /summary.pdf\r\n',
      'location: /a, /a\r\n',
      'Location: , /b\r\n',
      'location: /a, \r\n',
      'location: , \r\n',
      'location: /a  \r\n',
    ]) {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
      });

      lastXHR.status = 302;
      lastXHR.responseURL = 'https://api.test/start';
      lastXHR.getAllResponseHeadersResult = lines;
      lastXHR.response = textBody('');
      lastXHR.simulateLoad();
      located.push((await promise).headers.location);
    }

    expect(located).toEqual([
      '/files/Project, /summary.pdf',
      '/a, /a',
      ', /b',
      '/a,',
      ',',
      '/a',
    ]);
  });

  test('a header on lines of its own is joined, as a browser joins it', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.getAllResponseHeadersResult = 'x-multi: a\r\nX-Multi: b\r\n';
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.headers['x-multi']).toBe('a, b');
  });

  test('an unfollowed redirect of a relative request URL reports its target', async () => {
    const originalDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://app.test/dir/page',
    };

    try {
      const promise = new XHRAdapter().send({
        requestURL: '/api/start',
        method: 'GET',
        headers: {},
      });

      lastXHR.status = 302;
      lastXHR.responseURL = 'https://app.test/api/start';
      lastXHR.getAllResponseHeadersResult = 'location: next\r\n';
      lastXHR.response = textBody('');
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.wasRedirectDetected).toBe(true);
      expect(response.detectedRedirectURL).toBe('https://app.test/api/next');
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
    }
  });

  test('a 3xx handed over unfollowed reads its raw UTF-8 Location as the text it names', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
    });

    // The XHR hands header bytes over a character per byte, as a browser's does.
    lastXHR.status = 302;
    lastXHR.responseURL = 'https://api.test/start';
    lastXHR.getAllResponseHeadersResult = 'location: /caf\u00c3\u00a9\r\n';
    lastXHR.response = textBody('');
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.headers['location']).toBe('/caf\u00e9');
    expect(response.detectedRedirectURL).toBe('https://api.test/caf%C3%A9');
  });

  test('a path-relative request URL is not taken for a followed redirect', async () => {
    const originalDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://app.test/dir/page',
    };

    try {
      const promise = new XHRAdapter().send({
        requestURL: 'api/start',
        method: 'GET',
        headers: {},
      });

      // Where the browser sent it: resolved against the page as a document, not a directory.
      lastXHR.status = 200;
      lastXHR.responseURL = 'https://app.test/dir/api/start';
      lastXHR.response = textBody('ok');
      lastXHR.simulateLoad();
      const response = await promise;

      expect(response.status).toBe(200);
      expect(response.wasRedirectDetected).toBe(false);
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
    }
  });

  test('a missing method is refused rather than sent as "undefined"', async () => {
    const outcome = await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/x',
        method: undefined as unknown as 'GET',
        headers: {},
      })
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );

    expect(outcome).toBeInstanceOf(TypeError);
    expect(outcome?.message).toContain('method is required');
  });

  test('an abort once the headers are in carries the real status', async () => {
    const controller = new AbortController();
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/slow',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });

    lastXHR.readyState = 3; // LOADING: headers received, body arriving
    lastXHR.status = 200;
    lastXHR.getAllResponseHeadersResult = 'content-type: text/plain\r\n';
    controller.abort();
    lastXHR.simulateAbort();

    const failure = (await promise.catch((error: unknown) => error)) as Record<
      PropertyKey,
      unknown
    >;
    expect(failure[RESPONSE_STREAM_ABORT_FLAG]).toBe(true);
    expect(failure[STREAM_ABORT_STATUS_KEY]).toBe(200);
  });

  test('an abort after a redirect the browser followed resolves the redirect', async () => {
    const controller = new AbortController();
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/redir',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });

    lastXHR.readyState = 3;
    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/slow';
    controller.abort();
    lastXHR.simulateAbort();

    const response = await promise;
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://api.test/slow');
    expect(response.status).toBe(0);
  });

  test('HTTPClient refuses a GET with a body through XHRAdapter in a browser', async () => {
    const browserGlobals = globalThis as {
      window?: unknown;
      document?: unknown;
    };
    browserGlobals.window = globalThis;
    browserGlobals.document = {};
    try {
      const client = new HTTPClient({
        adapter: new XHRAdapter(),
        baseURL: 'https://api.test',
      });
      const builder = client.get('/echo').json({ a: 1 });
      await builder.send();
      expect(builder.error?.code).toBe('request_setup_error');
    } finally {
      delete browserGlobals.window;
      delete browserGlobals.document;
    }
  });

  test('driven directly in a browser, a GET or HEAD with a body is refused as non-retryable before upload progress', async () => {
    const browserGlobals = globalThis as {
      window?: unknown;
      document?: unknown;
    };
    browserGlobals.window = globalThis;
    browserGlobals.document = {};
    try {
      for (const [method, body] of [
        ['GET', ''],
        ['HEAD', 'payload'],
        ['get', new Uint8Array(1)],
      ] as const) {
        const uploadEvents: unknown[] = [];
        lastXHR = undefined as unknown as typeof lastXHR;
        const outcome = await new XHRAdapter()
          .send({
            requestURL: 'https://api.test/echo',
            method,
            headers: {},
            body,
            onUploadProgress: (event) => uploadEvents.push(event),
          })
          .then(
            () => undefined,
            (error: unknown) => error as Record<PropertyKey, unknown>,
          );

        expect(outcome).toBeInstanceOf(Error);
        expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
        expect(String(outcome?.message)).toContain('with a body');
        expect(String(outcome?.message)).not.toContain('payload');
        expect(uploadEvents).toEqual([]);
        expect(lastXHR).toBeUndefined();
      }
    } finally {
      delete browserGlobals.window;
      delete browserGlobals.document;
    }
  });

  test('driven directly in a browser, a TRACE or TRACK is refused in the words the client uses', async () => {
    const browserGlobals = globalThis as {
      window?: unknown;
      document?: unknown;
    };
    browserGlobals.window = globalThis;
    browserGlobals.document = {};
    try {
      for (const method of ['TRACE', 'track']) {
        lastXHR = undefined as unknown as typeof lastXHR;
        const outcome = await new XHRAdapter()
          .send({ requestURL: 'https://api.test/echo', method, headers: {} })
          .then(
            () => undefined,
            (error: unknown) => error as Record<PropertyKey, unknown>,
          );
        const client = new HTTPClient({ adapter: new XHRAdapter() });
        const builder = client.request(method, 'https://api.test/echo');
        await builder.send();

        expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
        expect(outcome?.message).toBe(builder.error?.cause?.message);
        expect(String(outcome?.message)).toContain('Fetch Standard forbids');
        expect(lastXHR).toBeUndefined();
      }
    } finally {
      delete browserGlobals.window;
      delete browserGlobals.document;
    }
  });

  test('outside a browser an XHR TRACE is opened', async () => {
    const sending = new XHRAdapter().send({
      requestURL: 'https://api.test/echo',
      method: 'TRACE',
      headers: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lastXHR.openArgs?.method).toBe('TRACE');
    lastXHR.status = 200;
    lastXHR.simulateLoad();
    expect((await sending).status).toBe(200);
  });

  test('outside a browser a request to port 0 is refused before the XHR is opened, while another blocked port is sent', async () => {
    lastXHR = undefined as unknown as typeof lastXHR;
    const outcome = await new XHRAdapter()
      .send({ requestURL: 'https://api.test:0/x', method: 'GET', headers: {} })
      .then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

    expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(String(outcome?.message)).toContain('port 0');
    expect(lastXHR).toBeUndefined();

    // A port only the Fetch Standard blocks, which a non-browser XHR may reach.
    const sending = new XHRAdapter().send({
      requestURL: 'https://api.test:6000/x',
      method: 'GET',
      headers: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lastXHR.openArgs?.url).toBe('https://api.test:6000/x');
    lastXHR.status = 204;
    lastXHR.responseURL = 'https://api.test:6000/x';
    lastXHR.simulateLoad();
    expect((await sending).status).toBe(204);
  });

  test("a caller's Content-Length is neither sent nor shown to observers", async () => {
    const client = new HTTPClient({
      adapter: new XHRAdapter(),
      baseURL: 'https://api.test',
    });
    const observed: Array<Record<string, string | string[]>> = [];
    client.addResponseObserver((_response, request) => {
      observed.push(request.headers);
    });
    const sending = client
      .post('/x')
      .headers({ 'content-length': '999' })
      .text('abc')
      .send();
    await new Promise((resolve) => setTimeout(resolve, 0));
    lastXHR.status = 204;
    lastXHR.simulateLoad();
    await sending;

    expect(lastXHR.requestHeaders['content-length']).toBeUndefined();
    expect(observed).toHaveLength(1);
    expect(Object.hasOwn(observed[0], 'content-length')).toBe(false);
  });

  test('outside a browser an XHR GET with a body is sent', async () => {
    const client = new HTTPClient({
      adapter: new XHRAdapter(),
      baseURL: 'https://api.test',
    });
    const sending = client.get('/echo').json({ a: 1 }).send();
    await new Promise((resolve) => setTimeout(resolve, 0));
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    const response = await sending;
    expect(response.status).toBe(200);
    expect(lastXHR.sentBody).not.toBeNull();
  });

  test('a cancel after a browser-followed redirect still ends cancelled', async () => {
    const client = new HTTPClient({
      adapter: new XHRAdapter(),
      baseURL: 'https://api.test',
    });
    const builder = client.get('/redir');
    const sending = builder.send();
    await new Promise((resolve) => setTimeout(resolve, 0));
    lastXHR.readyState = 3;
    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/slow';
    builder.cancel();
    lastXHR.simulateAbort();
    const response = await sending;
    expect(response.isCancelled).toBe(true);
    expect(builder.error?.code).toBe('cancelled');
  });

  test('response header names are lowercased in ASCII only', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.getAllResponseHeadersResult = 'x-key: a\r\nX-\u212Aey: b\r\n';
    lastXHR.simulateLoad();
    const response = await promise;
    expect(response.headers['x-key']).toBe('a');
    // Kept under its own name, not folded in or dropped.
    expect(response.headers['x-\u212Aey']).toBe('b');
  });

  test('audit: request fields are read once, so a listener never reads one again', async () => {
    let methodReads = 0;
    const request = {
      requestURL: 'https://api.test/data',
      headers: {},
      get method() {
        methodReads++;
        if (methodReads > 1) {
          throw new Error('method read again');
        }
        return 'GET';
      },
    } as unknown as AdapterRequest;
    const promise = new XHRAdapter().send(request);

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    expect(() => lastXHR.simulateLoad()).not.toThrow();

    expect((await promise).status).toBe(200);
    expect(methodReads).toBe(1);
  });

  test('audit: a method open takes as a number is read as the string it sent', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 1 as unknown as 'GET',
      headers: {},
    });

    expect(lastXHR.openArgs?.method).toBe('1');
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    expect(() => lastXHR.simulateLoad()).not.toThrow();
    expect((await promise).status).toBe(200);
  });

  test('audit: a request field that throws when read rejects rather than throwing', async () => {
    const request = {
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      get onUploadProgress() {
        throw new Error('getter failed');
      },
    } as unknown as AdapterRequest;
    let thrown: unknown;
    let promise: Promise<unknown> = Promise.resolve();
    try {
      promise = new XHRAdapter().send(request);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeUndefined();
    const outcome = await promise.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((outcome as Error).message).toBe('getter failed');
    expect(
      (outcome as Record<string, unknown>)[
        NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
      ],
    ).toBe(true);
  });

  test('a signal that throws on removal does not throw out of the settle', async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    signal.removeEventListener = () => {
      throw new Error('removal refused');
    };
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal,
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    expect(() => lastXHR.simulateLoad()).not.toThrow();
    expect((await promise).status).toBe(200);
  });

  test('returns status and body on successful load', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('hello world');
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.status).toBe(200);
    expect(response.body).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(response.body as Uint8Array)).toBe(
      'hello world',
    );
  });

  test('parses response headers as lowercase keys', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('{}');
    lastXHR.getAllResponseHeadersResult =
      'Content-Type: application/json\r\nX-Custom: value\r\n';
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.headers['content-type']).toBe('application/json');
    expect(response.headers['x-custom']).toBe('value');
    // No uppercase keys
    for (const key of Object.keys(response.headers)) {
      expect(key).toBe(key.toLowerCase());
    }
  });

  test('keeps a __proto__ response header as an own key', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('{}');
    lastXHR.getAllResponseHeadersResult = '__proto__: x\r\nX-Custom: value\r\n';
    lastXHR.simulateLoad();

    const response = await promise;

    expect(Object.hasOwn(response.headers, '__proto__')).toBe(true);
    expect(
      Object.getOwnPropertyDescriptor(response.headers, '__proto__')?.value,
    ).toBe('x');
    expect(Object.getPrototypeOf(response.headers)).toBe(Object.prototype);
    expect(response.headers['x-custom']).toBe('value');
  });

  test('collects set-cookie headers as string[]', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/data';
    lastXHR.response = textBody('ok');
    lastXHR.getAllResponseHeadersResult =
      'set-cookie: session=abc\r\nset-cookie: theme=dark\r\n';
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.headers['set-cookie']).toEqual([
      'session=abc',
      'theme=dark',
    ]);
  });

  test.each([
    {
      name: 'is dropped when it may be several the XHR joined',
      line: 'sid=abc; Path=/; HttpOnly, role=user; Path=/admin',
      expected: undefined,
    },
    {
      name: 'is kept when its comma is a date',
      line: 'theme=dark; Expires=Wed, 21 Oct 2037 07:28:00 GMT',
      expected: ['theme=dark; Expires=Wed, 21 Oct 2037 07:28:00 GMT'],
    },
  ])('a lone set-cookie line $name', async ({ line, expected }) => {
    // An XHR outside a browser may join repeated `Set-Cookie`s with commas: such a line
    // cannot be split safely, and kept whole it would give `sid` the other's `Path`.
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/data';
    lastXHR.response = textBody('ok');
    lastXHR.getAllResponseHeadersResult = `set-cookie: ${line}\r\n`;
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.headers['set-cookie'] as unknown).toEqual(expected);
  });

  test('keeps each set-cookie line whole when the XHR gives several', async () => {
    // An XHR that gives each `Set-Cookie` a line of its own joined none of them, so a
    // comma before another `name=value` is part of that one cookie.
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/data';
    lastXHR.response = textBody('ok');
    lastXHR.getAllResponseHeadersResult =
      'set-cookie: session={"id":"x","sig":"abcd=="}; Path=/; HttpOnly\r\n' +
      'set-cookie: prefs=a,b=c\r\n' +
      'set-cookie: lang=en\r\n';
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.headers['set-cookie']).toEqual([
      'session={"id":"x","sig":"abcd=="}; Path=/; HttpOnly',
      'prefs=a,b=c',
      'lang=en',
    ]);
  });

  test('returns null body for HEAD requests', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'HEAD',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ignored');
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.body).toBeNull();
  });

  test('returns null body for 204 responses', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'DELETE',
      headers: {},
    });

    lastXHR.status = 204;
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });

  test('returns null body for 304 responses', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 304;
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
  });

  test('returns status 0 transport error on network failure', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.simulateError();

    const response = await promise;

    expect(response.status).toBe(0);
    expect(response.isTransportError).toBe(true);
    expect(response.headers).toEqual({});
    expect(response.body).toBeNull();
    expect(response.errorCause).toBeInstanceOf(Error);
  });

  test('an empty upload completes as 0 of 0 bytes, not a stand-in 1', async () => {
    const adapter = new XHRAdapter();
    const events: unknown[] = [];
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: '',
      onUploadProgress: (event) => events.push(event),
    });

    lastXHR.upload.dispatch('load', {
      loaded: 0,
      total: 0,
      lengthComputable: true,
    });
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;

    expect(events.at(-1)).toEqual({ loaded: 0, total: 0, progress: 1 });
  });

  test('leaves both replay signals unset after an upload progressed', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'PUT',
      headers: {},
      body: 'payload',
    });

    lastXHR.simulateUploadProgress(64, 128);
    lastXHR.simulateError();

    const response = await promise;

    expect(response.status).toBe(0);
    expect(response.isTransportError).toBe(true);
    // `isRetryable: false` blocks a retry for every method, so it is not
    // inferred from upload progress — an idempotent PUT stays retryable after
    // an ordinary network error.
    expect(response.isRetryable).toBeUndefined();
    expect(response.wasDefinitelyNotSent).toBeUndefined();
  });

  test('leaves both replay signals unset after a completed zero-byte upload', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: '',
    });

    // upload.load fires with loaded: 0 for an empty request body, so neither
    // the byte count nor completion says anything usable about delivery.
    lastXHR.simulateUploadLoad();
    lastXHR.simulateError();

    const response = await promise;

    expect(response.isRetryable).toBeUndefined();
    expect(response.wasDefinitelyNotSent).toBeUndefined();
  });

  test('never claims non-delivery when no upload progress was observed', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'payload',
    });

    lastXHR.simulateError();

    const response = await promise;

    // Upload progress is suppressed for cross-origin requests CORS does not
    // grant access to, and such a request may still have been delivered.
    // Absence of progress is not evidence that nothing was sent, so this
    // adapter never claims replay safety.
    expect(response.wasDefinitelyNotSent).toBeUndefined();
    expect(response.isRetryable).toBeUndefined();
  });

  test('rejects with AbortError on timeout', () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.simulateTimeout();

    return expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('browser-fired timeout event sets XHR_BROWSER_TIMEOUT_FLAG so client classifies as timeout not cancel', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.simulateTimeout();

    const err = await promise.catch((error: unknown) => error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Record<string, unknown>)[XHR_BROWSER_TIMEOUT_FLAG]).toBe(
      true,
    );
  });

  test('rejects with AbortError on XHR abort event', () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.simulateAbort();

    return expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('calls xhr.abort() when AbortSignal fires', () => {
    const controller = new AbortController();

    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });

    controller.abort();
    lastXHR.simulateAbort(); // XHR fires abort event after xhr.abort() is called

    expect(lastXHR.abortCalled).toBe(true);
    return expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('rejects immediately when AbortSignal is already aborted', () => {
    const controller = new AbortController();
    controller.abort();

    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });

    return expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('sends string body', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":"Alice"}',
    });

    lastXHR.status = 201;
    lastXHR.response = textBody('{}');
    lastXHR.simulateLoad();

    await promise;

    expect(lastXHR.sentBody).toBe('{"name":"Alice"}');
  });

  test('sends null body when body is omitted', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    expect(lastXHR.sentBody).toBeNull();
  });

  test('sends null body when body is explicitly null', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: null,
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    expect(lastXHR.sentBody).toBeNull();
  });

  test('sends Uint8Array body', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/upload',
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    expect(lastXHR.sentBody).toBe(bytes);
  });

  test('fires 0% upload progress before send, then 100% on upload load', async () => {
    const uploadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];

    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'payload',
      onUploadProgress: (e) => uploadEvents.push(e),
    });

    lastXHR.simulateUploadLoad(); // upload complete
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    expect(uploadEvents[0]).toEqual({ loaded: 0, total: 0, progress: 0 });
    // The browser reported no bytes, so the body's own size: `payload` is 7.
    expect(uploadEvents[uploadEvents.length - 1]).toEqual({
      loaded: 7,
      total: 7,
      progress: 1,
    });
  });

  test('fires intermediate upload progress events', async () => {
    const uploadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];

    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/upload',
      method: 'POST',
      headers: {},
      body: 'data',
      onUploadProgress: (e) => uploadEvents.push(e),
    });

    lastXHR.simulateUploadProgress(500, 1000);
    lastXHR.simulateUploadProgress(1000, 1000);
    lastXHR.simulateUploadLoad();

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    // Event order: 0% (pre-send) → 50% → 100% (from progress event, not upload load)
    expect(uploadEvents.length).toBe(3);
    expect(uploadEvents[0]).toEqual({ loaded: 0, total: 0, progress: 0 });
    expect(uploadEvents[1]).toEqual({
      loaded: 500,
      total: 1000,
      progress: 0.5,
    });
    expect(uploadEvents[2]).toEqual({ loaded: 1000, total: 1000, progress: 1 });
  });

  test('upload fallback reports 0/0 for requests with no body', async () => {
    const uploadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];

    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onUploadProgress: (e) => uploadEvents.push(e),
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    expect(uploadEvents).toEqual([
      { loaded: 0, total: 0, progress: 0 },
      { loaded: 0, total: 0, progress: 1 },
    ]);
  });

  test('fires 100% download progress on load', async () => {
    const downloadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];

    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onDownloadProgress: (e) => downloadEvents.push(e),
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('hello');
    lastXHR.simulateLoad();

    await promise;

    const last = downloadEvents[downloadEvents.length - 1];
    expect(last.progress).toBe(1);
    expect(last.loaded).toBe(5); // 'hello' is 5 bytes
    expect(last.total).toBe(5);
  });

  test('deduplicates download 100%: progress event at 100% prevents duplicate from load', async () => {
    const events: number[] = [];
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onDownloadProgress: (e) => events.push(e.progress),
    });

    lastXHR.simulateDownloadProgress(1024, 1024); // fires exactly 100%
    lastXHR.status = 200;
    lastXHR.response = new ArrayBuffer(1024);
    lastXHR.simulateLoad();

    await promise;

    // The last event reported the whole body, so load skips its own — exactly one 100%
    expect(events).toEqual([1]);
  });

  test('fires intermediate download progress events', async () => {
    const downloadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];

    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onDownloadProgress: (e) => downloadEvents.push(e),
    });

    lastXHR.simulateDownloadProgress(256, 1024);
    lastXHR.simulateDownloadProgress(512, 1024);

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    // Event order: 25% → 50% from progress events, then 100% from load handler
    expect(downloadEvents.length).toBe(3);
    expect(downloadEvents[0]).toEqual({
      loaded: 256,
      total: 1024,
      progress: 0.25,
    });
    expect(downloadEvents[1]).toEqual({
      loaded: 512,
      total: 1024,
      progress: 0.5,
    });
    expect(downloadEvents[2]).toEqual({ loaded: 2, total: 2, progress: 1 }); // 'ok' is 2 bytes
  });

  test('download progress reports -1 when length is not computable', async () => {
    const downloadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];

    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onDownloadProgress: (e) => downloadEvents.push(e),
    });

    // total=0 → FakeXHR sets lengthComputable:false → adapter reports progress:-1
    lastXHR.simulateDownloadProgress(100, 0);

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();

    await promise;

    // An unknown length reports what has arrived as the total, as NodeAdapter does.
    expect(downloadEvents[0]).toEqual({
      loaded: 100,
      total: 100,
      progress: -1,
    });
  });

  test('preserves 4xx/5xx status codes', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 404;
    lastXHR.response = textBody('not found');
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.status).toBe(404);
    expect(response.isTransportError).toBeUndefined();
  });

  test('sets wasRedirectDetected and wasRedirectFollowed when responseURL differs', async () => {
    const uploadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];
    const downloadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/original',
      method: 'GET',
      headers: {},
      onUploadProgress: (e) => uploadEvents.push(e),
      onDownloadProgress: (e) => downloadEvents.push(e),
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    // Simulate a browser-followed redirect to a different URL
    lastXHR.responseURL = 'https://api.test/redirected';
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response).toEqual({
      status: 0,
      wasRedirectDetected: true,
      detectedRedirectURL: 'https://api.test/redirected',
      headers: {},
      body: null,
    });
    expect(uploadEvents).toEqual([
      { loaded: 0, total: 0, progress: 0 },
      { loaded: 0, total: 0, progress: 1 },
    ]);
    expect(downloadEvents).toEqual([{ loaded: 0, total: 0, progress: 1 }]);
  });

  test('does not set wasRedirectDetected when responseURL matches request URL', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.responseURL = 'https://api.test/data'; // same URL — no redirect
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.wasRedirectDetected).toBe(false);
    expect(response.status).toBe(200);
  });

  test.each([
    [
      'https://app.test',
      'http://api.test/data',
      'https://api.test/data',
      false,
    ],
    [
      'https://app.test',
      'http://api.test:8080/data',
      'https://api.test:8080/data',
      false,
    ],
    ['http://app.test', 'http://api.test/data', 'https://api.test/data', true],
    [
      'https://app.test',
      'http://localhost/data',
      'https://localhost/data',
      true,
    ],
    [
      'https://app.test',
      'http://api.test/data',
      'https://api.test/other',
      true,
    ],
    [
      'https://app.test',
      'http://api.test/data',
      'https://api.test:8443/data',
      true,
    ],
  ])(
    'on a page at %s, %s answered from %s is a redirect: %p',
    async (pageOrigin, requestURL, responseURL, isRedirect) => {
      const response = await withPageOrigin(pageOrigin, async () => {
        const promise = new XHRAdapter().send({
          requestURL,
          method: 'GET',
          headers: {},
        });

        lastXHR.status = 200;
        lastXHR.response = textBody('ok');
        lastXHR.responseURL = responseURL;
        lastXHR.simulateLoad();

        return await promise;
      });

      expect(response.wasRedirectDetected).toBe(isRedirect);
      expect(response.status).toBe(isRedirect ? 0 : 200);
    },
  );

  test('a sandboxed https: frame, whose origin is null, reads an upgrade by its location', async () => {
    const response = await withGlobal(
      'location',
      { href: 'https://app.test/', origin: 'https://app.test' },
      async () =>
        await withGlobal('origin', 'null', async () => {
          const promise = new XHRAdapter().send({
            requestURL: 'http://api.test/data',
            method: 'GET',
            headers: {},
          });

          lastXHR.status = 200;
          lastXHR.response = textBody('ok');
          lastXHR.responseURL = 'https://api.test/data';
          lastXHR.simulateLoad();

          return await promise;
        }),
    );

    expect(response.wasRedirectDetected).toBe(false);
    expect(response.status).toBe(200);
  });

  test('an http: page whose global origin a script replaced is still an http: page: a redirect to https: is not read as an upgrade', async () => {
    // A classic script's `var origin = 'https://app.test'` on an `http:` page: the
    // global's `origin` is replaceable, its `location` is not.
    const response = await withGlobal(
      'location',
      { href: 'http://app.test/', origin: 'http://app.test' },
      async () =>
        await withGlobal('origin', 'https://app.test', async () => {
          const promise = new XHRAdapter().send({
            requestURL: 'http://api.test/data',
            method: 'GET',
            headers: {},
          });

          lastXHR.status = 200;
          lastXHR.response = textBody('ok');
          lastXHR.responseURL = 'https://api.test/data';
          lastXHR.simulateLoad();

          return await promise;
        }),
    );

    expect(response.wasRedirectDetected).toBe(true);
    expect(response.status).toBe(0);
    expect(response.detectedRedirectURL).toBe('https://api.test/data');
  });

  test("a replaced global origin does not make a cross-origin response read as the page's own", async () => {
    // Same-origin with the page, a missing `Content-Encoding` would prove the body
    // uncoded, and it would be stopped mid-download; cross-origin, it is left to `load`.
    const result = await withGlobal(
      'location',
      { href: 'https://app.test/', origin: 'https://app.test' },
      async () =>
        await withGlobal(
          'origin',
          'https://api.test',
          async () => await sendPastLimitWithoutCoding('https://api.test/big'),
        ),
    );

    // The 1,000 bytes loaded are within the limit.
    expect(result.abortCalled).toBe(false);
    expect(result.streamErrorCode).toBeUndefined();
  });

  test("a document whose URL names no origin (about:srcdoc) takes its global's, the creator's", async () => {
    const response = await withGlobal(
      'location',
      { href: 'about:srcdoc', origin: 'null' },
      async () =>
        await withGlobal('origin', 'https://app.test', async () => {
          const promise = new XHRAdapter().send({
            requestURL: 'http://api.test/data',
            method: 'GET',
            headers: {},
          });

          lastXHR.status = 200;
          lastXHR.response = textBody('ok');
          lastXHR.responseURL = 'https://api.test/data';
          lastXHR.simulateLoad();

          return await promise;
        }),
    );

    // An `https:` page's frame: the browser upgraded the request.
    expect(response.wasRedirectDetected).toBe(false);
    expect(response.status).toBe(200);
  });

  test.each([
    ['http://api.test/a', 'https://api.test/b'],
    // A Location with no fragment inherits the request's, an empty one included.
    ['http://api.test/a#', 'https://api.test/b#'],
    ['http://api.test/a#top', 'https://api.test/b#top'],
  ])(
    'a 3xx handed over unfollowed after an upgrade resolves its Location against the https: URL that answered: %s',
    async (requestURL, expected) => {
      const response = await withPageOrigin('https://app.test', async () => {
        const promise = new XHRAdapter().send({
          requestURL,
          method: 'GET',
          headers: {},
        });

        // An XHR that does not follow it, as one outside a browser hands a 3xx over.
        lastXHR.status = 308;
        lastXHR.getAllResponseHeadersResult = 'location: /b\r\n';
        lastXHR.response = textBody('');
        lastXHR.responseURL = 'https://api.test/a';
        lastXHR.simulateLoad();

        return await promise;
      });

      expect(response.status).toBe(308);
      expect(response.wasRedirectDetected).toBe(true);
      expect(response.detectedRedirectURL).toBe(expected);
    },
  );

  test('a 3xx whose upgrade the XHR shows only at load resolves its Location against the https: URL that answered', async () => {
    const response = await withPageOrigin('https://app.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'http://api.test/a',
        method: 'GET',
        headers: {},
      });

      // The status and headers arrive with no URL; the upgraded one shows at `load`.
      lastXHR.simulateHeadersReceived(308, 'location: /b\r\n');
      lastXHR.response = textBody('');
      lastXHR.responseURL = 'https://api.test/a';
      lastXHR.simulateLoad();

      return await promise;
    });

    expect(response.status).toBe(308);
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://api.test/b');
  });

  test('an upgraded same-host request past maxResponseBytes is refused mid-download, as a same-origin one is', async () => {
    const result = await withPageOrigin(
      'https://app.test',
      async () =>
        await sendPastLimitWithoutCoding(
          'http://app.test/big',
          'https://app.test/big',
        ),
    );

    expect(result.abortCalled).toBe(true);
    expect(result.wasRedirectDetected).toBe(false);
    expect(result.streamErrorCode).toBe('response_too_large');
  });

  test('does not treat fragment-only URL differences as redirect', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data#client-fragment',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    // Browsers do not include fragments in HTTP requests, so this should not be
    // interpreted as a redirect.
    lastXHR.responseURL = 'https://api.test/data';
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.wasRedirectDetected).toBe(false);
    expect(response.status).toBe(200);
  });

  test('resolves relative request URLs against document.baseURI for redirect detection', async () => {
    const originalWindow = (globalThis as Record<string, unknown>).window;
    const originalDocument = (globalThis as Record<string, unknown>).document;

    (globalThis as Record<string, unknown>).window = {
      location: { href: 'https://app.test/shell/index.html' },
    };
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://cdn.test/base/',
    };

    try {
      const adapter = new XHRAdapter();
      const promise = adapter.send({
        requestURL: '/api/data',
        method: 'GET',
        headers: {},
      });

      lastXHR.status = 200;
      lastXHR.response = textBody('ok');
      lastXHR.responseURL = 'https://cdn.test/api/data';
      lastXHR.simulateLoad();

      const response = await promise;

      expect(response.wasRedirectDetected).toBe(false);
      expect(response.status).toBe(200);
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = originalWindow;
      }

      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
    }
  });

  test('detects browser-followed redirect when a relative request URL lands on a different final URL', async () => {
    const originalWindow = (globalThis as Record<string, unknown>).window;
    const originalDocument = (globalThis as Record<string, unknown>).document;

    (globalThis as Record<string, unknown>).window = {
      location: { href: 'https://app.test/shell/index.html' },
    };
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://cdn.test/base/',
    };

    try {
      const adapter = new XHRAdapter();
      const promise = adapter.send({
        requestURL: '/api/data',
        method: 'GET',
        headers: {},
      });

      lastXHR.status = 200;
      lastXHR.response = textBody('ok');
      // Simulate the browser auto-following a redirect away from the original
      // same-origin request target resolved from document.baseURI.
      lastXHR.responseURL = 'https://cdn.test/login';
      lastXHR.simulateLoad();

      const response = await promise;

      expect(response).toEqual({
        status: 0,
        wasRedirectDetected: true,
        detectedRedirectURL: 'https://cdn.test/login',
        headers: {},
        body: null,
      });
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = originalWindow;
      }

      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
    }
  });

  test('a responseURL that does not parse is taken for a redirect, with no detectedRedirectURL', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    // An absolute URL is what was opened, and a value that does not parse cannot name it.
    lastXHR.responseURL = 'not a url at all';
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response).toEqual({
      status: 0,
      wasRedirectDetected: true,
      headers: {},
      body: null,
    });
    expect(Object.hasOwn(response, 'detectedRedirectURL')).toBe(false);
  });

  test('returns empty headers object when getAllResponseHeaders returns empty string', async () => {
    const adapter = new XHRAdapter();
    const promise = adapter.send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.getAllResponseHeadersResult = '';
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.headers).toEqual({});
  });

  test('an XHR with no upload sends without per-chunk upload progress', async () => {
    const uploads: number[] = [];
    (globalThis as Record<string, unknown>).XMLHttpRequest = class extends (
      FakeXHR
    ) {
      constructor() {
        super();
        Object.defineProperty(this, 'upload', { value: undefined });
      }
    };

    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/x',
      method: 'POST',
      headers: {},
      body: 'hello',
      onUploadProgress: (event) => {
        uploads.push(event.progress);
      },
    });

    const xhr = FakeXHR.instances[0];
    if (!xhr) {
      throw new Error('FakeXHR instance was not initialized');
    }
    expect(xhr.sentBody).toBe('hello');
    xhr.status = 200;
    xhr.response = textBody('ok');
    xhr.simulateLoad();
    const response = await promise;

    expect(response.status).toBe(200);
    expect(uploads).toEqual([0, 1]);
  });

  test('an XHR whose upload throws is refused as non-retryable and takes its abort listener off the signal', async () => {
    let added = 0;
    let removed = 0;
    const signal = {
      aborted: false,
      addEventListener() {
        added++;
      },
      removeEventListener() {
        removed++;
      },
    };
    (globalThis as Record<string, unknown>).XMLHttpRequest = class extends (
      FakeXHR
    ) {
      constructor() {
        super();
        Object.defineProperty(this, 'upload', {
          get() {
            throw new Error('upload getter failed');
          },
        });
      }
    };

    const outcome = await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/x',
        method: 'POST',
        headers: {},
        body: 'hello',
        signal: signal as unknown as AbortSignal,
        // Read and listened on only when upload progress is asked for.
        onUploadProgress: () => {},
      })
      .then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

    expect((outcome as unknown as Error).message).toBe('upload getter failed');
    expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(added).toBe(1);
    expect(removed).toBe(1);
    expect(FakeXHR.instances[0]?.sentBody).toBeNull();
  });

  test('an XHR whose upload addEventListener throws is refused as non-retryable and takes its abort listener off the signal', async () => {
    let added = 0;
    let removed = 0;
    const signal = {
      aborted: false,
      addEventListener() {
        added++;
      },
      removeEventListener() {
        removed++;
      },
    };
    (globalThis as Record<string, unknown>).XMLHttpRequest = class extends (
      FakeXHR
    ) {
      constructor() {
        super();
        Object.defineProperty(this, 'upload', {
          value: {
            addEventListener() {
              throw new Error('upload listener refused');
            },
          },
        });
      }
    };

    const outcome = await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/x',
        method: 'POST',
        headers: {},
        body: 'hello',
        signal: signal as unknown as AbortSignal,
        // Read and listened on only when upload progress is asked for.
        onUploadProgress: () => {},
      })
      .then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

    expect((outcome as unknown as Error).message).toBe(
      'upload listener refused',
    );
    expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(added).toBe(1);
    expect(removed).toBe(1);
    expect(FakeXHR.instances[0]?.sentBody).toBeNull();
  });

  test('a relative request URL with no base to resolve it against is refused as non-retryable', async () => {
    // No `document` or `location`: nothing to resolve the URL against.
    expect((globalThis as Record<string, unknown>).document).toBeUndefined();
    expect((globalThis as Record<string, unknown>).location).toBeUndefined();

    for (const requestURL of [
      '/start',
      '//h.test/start',
      'api/x',
      'not a url',
      'http://[::1',
    ]) {
      FakeXHR.instances = [];

      const outcome = await new XHRAdapter()
        .send({ requestURL, method: 'GET', headers: {} })
        .then(
          () => undefined,
          (error: unknown) => error as Record<PropertyKey, unknown>,
        );

      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as unknown as Error).name).toBe('TypeError');
      expect((outcome as unknown as Error).message).toBe(
        'XHRAdapter request URL could not be resolved to an absolute URL (no document or location base, or not a valid URL)',
      );
      expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
      // Neither opened nor sent.
      expect(FakeXHR.instances[0]?.openArgs ?? null).toBeNull();
      expect(FakeXHR.instances[0]?.sentBody ?? null).toBeNull();
    }
  });

  test('a root-relative request URL redirected to another host is detected', async () => {
    const originalDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://app.test/dir/page',
    };

    try {
      const promise = new XHRAdapter().send({
        requestURL: '/x',
        method: 'GET',
        headers: {},
      });

      // Same path and scheme, another host: only the host was redirected.
      lastXHR.status = 200;
      lastXHR.responseURL = 'https://other.test/x';
      lastXHR.response = textBody('elsewhere');
      lastXHR.simulateLoad();
      const response = await promise;

      expect(lastXHR.openArgs?.url).toBe('https://app.test/x');
      expect(response.status).toBe(0);
      expect(response.wasRedirectDetected).toBe(true);
      expect(response.detectedRedirectURL).toBe('https://other.test/x');
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
    }
  });

  test('a URL with credentials is refused before it is opened, whatever origin it names', async () => {
    const originalDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://api.test/page',
    };

    try {
      for (const [requestURL, initialURL] of [
        ['https://user:hunter2@api.test/x', 'https://api.test/start'],
        ['https://user@api.test/x', undefined],
        ['https://user:hunter2@evil.test/collect', 'https://api.test/start'],
        // Resolved against the page first.
        ['//u:p@api.test/x', 'https://api.test/start'],
      ] as const) {
        FakeXHR.instances = [];

        const outcome = await new XHRAdapter()
          .send({
            requestURL,
            ...(initialURL !== undefined ? { initialURL } : {}),
            method: 'GET',
            headers: {},
          })
          .then(
            () => undefined,
            (error: unknown) => error as Record<PropertyKey, unknown>,
          );

        expect(outcome).toBeInstanceOf(TypeError);
        expect((outcome as unknown as Error).message).toBe(
          'XHRAdapter does not send a URL with credentials (user:pass@). Set an Authorization header instead.',
        );
        expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
        expect(FakeXHR.instances[0]?.openArgs ?? null).toBeNull();
      }
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
    }
  });

  test("a URL with credentials is opened without them beside the request's own Authorization", async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://user:hunter2@api.test/x',
      method: 'GET',
      headers: { authorization: 'Bearer t' },
    });
    lastXHR.status = 204;
    lastXHR.responseURL = 'https://api.test/x';
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.status).toBe(204);
    expect(lastXHR.openArgs?.url).toBe('https://api.test/x');
  });

  test("a redirect from a URL with credentials does not report the request's own userinfo", async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://user:hunter2@api.test/start',
      method: 'GET',
      headers: { authorization: 'Bearer t' },
    });
    lastXHR.status = 302;
    lastXHR.responseURL = 'https://api.test/start';
    lastXHR.getAllResponseHeadersResult =
      'location: https://user:hunter2@api.test/next\r\n';
    lastXHR.response = textBody('');
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.detectedRedirectURL).toBe('https://api.test/next');
  });

  test('a relative request URL is resolved once, for what is opened and what is reported', async () => {
    const originalDocument = (globalThis as Record<string, unknown>).document;
    let reads = 0;
    (globalThis as Record<string, unknown>).document = {
      get baseURI(): string {
        reads++;
        return reads === 1
          ? 'https://api.test/v1/page'
          : 'https://api.test/v2/page';
      },
    };

    try {
      const promise = new XHRAdapter().send({
        requestURL: 'start',
        method: 'GET',
        headers: {},
      });
      lastXHR.status = 302;
      lastXHR.responseURL = 'https://api.test/v1/start';
      lastXHR.getAllResponseHeadersResult = 'location: next\r\n';
      lastXHR.response = textBody('');
      lastXHR.simulateLoad();
      const response = await promise;

      expect(lastXHR.openArgs?.url).toBe('https://api.test/v1/start');
      expect(response.detectedRedirectURL).toBe('https://api.test/v1/next');
      expect(reads).toBe(1);
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
    }
  });

  test('a URL that is not http(s) is refused as non-retryable before it is opened', async () => {
    for (const requestURL of [
      'file:///etc/hosts',
      'data:text/plain,hi',
      'blob:https://app.test/0b2c',
      'ftp://files.test/x',
    ]) {
      FakeXHR.instances = [];

      const outcome = await new XHRAdapter()
        .send({ requestURL, method: 'GET', headers: {} })
        .then(
          () => undefined,
          (error: unknown) => error as Record<PropertyKey, unknown>,
        );

      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as unknown as Error).message).toBe(
        `XHRAdapter sends http: and https: URLs only (got ${requestURL.slice(0, requestURL.indexOf(':') + 1)})`,
      );
      expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
      // Neither opened nor sent.
      expect(FakeXHR.instances[0]?.openArgs ?? null).toBeNull();
      expect(FakeXHR.instances[0]?.sentBody ?? null).toBeNull();
    }
  });

  test('a same-scheme URL with no slashes is read as a path under the page, as the request and as the initial URL', async () => {
    const originalDocument = (globalThis as Record<string, unknown>).document;
    const openedURL = async (
      requestURL: string,
      initialURL?: string,
    ): Promise<string | undefined> => {
      const promise = new XHRAdapter().send({
        requestURL,
        initialURL,
        method: 'GET',
        headers: {},
      });
      lastXHR.status = 204;
      lastXHR.responseURL = lastXHR.openArgs?.url ?? '';
      lastXHR.simulateLoad();
      await promise;
      return lastXHR.openArgs?.url;
    };

    try {
      (globalThis as Record<string, unknown>).document = {
        baseURI: 'https://app.test/dir/page',
      };
      // As the browser's XHR resolves it, not `https://next/`.
      expect(await openedURL('https:next')).toBe('https://app.test/dir/next');
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
    }
  });

  test('a request refused before it is sent reports no upload start', async () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = class extends (
      FakeXHR
    ) {
      constructor() {
        super();
        Object.defineProperty(this, 'upload', {
          get() {
            throw new Error('upload getter failed');
          },
        });
      }
    };

    const events: unknown[] = [];
    const outcome = await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/x',
        method: 'POST',
        headers: {},
        body: 'hello',
        onUploadProgress: (event) => events.push(event),
      })
      .then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

    expect((outcome as unknown as Error).message).toBe('upload getter failed');
    expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(FakeXHR.instances[0]?.sentBody).toBeNull();
    expect(events).toEqual([]);
  });
});

describe('XHRAdapter - headers and methods the runtime refuses', () => {
  test("a header or method the runtime refuses is reported without the runtime's error, which quotes the value", async () => {
    const secret = 'secret-token';
    // As Chrome refuses one, its message quoting what it refused.
    (globalThis as Record<string, unknown>).XMLHttpRequest = class extends (
      FakeXHR
    ) {
      public override open(method: string, url: string) {
        if (method !== 'GET') {
          throw new DOMException(
            `Failed to execute 'open' on 'XMLHttpRequest': '${method}' is not a valid HTTP method.`,
            'SyntaxError',
          );
        }
        super.open(method, url);
      }

      public override setRequestHeader(name: string, value: string) {
        if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
          throw new DOMException(
            `Failed to execute 'setRequestHeader' on 'XMLHttpRequest': '${name}' is not a valid HTTP header field name.`,
            'SyntaxError',
          );
        }
        if (value.includes('\n')) {
          throw new DOMException(
            `Failed to execute 'setRequestHeader' on 'XMLHttpRequest': '${value}' is not a valid HTTP header field value.`,
            'SyntaxError',
          );
        }
        super.setRequestHeader(name, value);
      }
    };
    const send = (request: Partial<AdapterRequest>) =>
      new XHRAdapter()
        .send({
          requestURL: 'https://api.test/x',
          method: 'GET',
          headers: {},
          ...request,
        })
        .then(
          () => undefined,
          (error: unknown) => error as Record<PropertyKey, unknown>,
        );

    const header = await send({
      headers: { authorization: `Bearer ${secret}\nx` },
    });
    expect(String(header?.message)).toBe(
      "XHRAdapter refused header 'authorization'",
    );
    expect(header?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(errorText(header)).not.toContain(secret);

    // A name that is not a token - a whole header line pasted in as one - is not written.
    const name = await send({
      headers: { [`Authorization: Bearer ${secret}`]: 'x' },
    });
    expect(String(name?.message)).toBe('XHRAdapter refused a header name');
    expect(name?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(errorText(name)).not.toContain(secret);

    const method = await send({ method: `X-${secret}` });
    expect(String(method?.message)).toBe(
      'XHRAdapter could not open the request: the runtime refused its method or URL',
    );
    expect(method?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(errorText(method)).not.toContain(secret);
  });

  test('a header the runtime refuses by a token name is not reported as a refused value', async () => {
    // An XHR outside a browser may refuse a name that is a token, which a browser never
    // does, so the refusal names the header without claiming which part of it failed.
    (globalThis as Record<string, unknown>).XMLHttpRequest = class extends (
      FakeXHR
    ) {
      public override setRequestHeader(name: string, value: string) {
        if (name === 'x-blocked') {
          throw new TypeError('header name not allowed');
        }
        super.setRequestHeader(name, value);
      }
    };

    const outcome = await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: { 'x-blocked': 'ok' },
      })
      .then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

    expect(String(outcome?.message)).toBe(
      "XHRAdapter refused header 'x-blocked'",
    );
    expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
  });
});

describe('XHRAdapter - progress callback cancels and cross-realm buffers', () => {
  test('a cancel from the 0% upload progress callback stops the request before it is sent', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/orders',
      method: 'POST',
      headers: {},
      body: 'x',
      signal: controller.signal,
      onUploadProgress: (event) => {
        if (event.progress === 0) {
          controller.abort('stop');
        }
      },
    });

    const rejection = await promise.then(
      () => undefined,
      (error: unknown) => error as Error,
    );

    expect(rejection?.name).toBe('AbortError');
    expect(lastXHR.sentBody).toBeNull();
  });

  test('a response buffer from another realm is read as the body', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/x',
      method: 'GET',
      headers: {},
    });
    lastXHR.status = 200;
    lastXHR.response = vm.runInNewContext(
      'new Uint8Array([104, 105]).buffer',
    ) as ArrayBuffer;
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.body).toEqual(new Uint8Array([104, 105]));
  });

  test('an abort from a final progress callback does not wipe the status and headers', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/x',
      method: 'GET',
      headers: {},
      signal: controller.signal,
      onDownloadProgress: (event) => {
        if (event.progress === 1) {
          controller.abort();
        }
      },
    });
    const xhr = lastXHR;
    xhr.status = 200;
    xhr.getAllResponseHeadersResult = 'content-type: text/plain\r\n';
    xhr.response = new Uint8Array([104, 105]).buffer;
    // As a real XHR does when aborted once done: reset to UNSENT.
    xhr.abort = () => {
      xhr.status = 0;
      xhr.getAllResponseHeadersResult = '';
    };
    xhr.simulateLoad();

    const response = await promise;

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/plain');
  });
});

test('XHRAdapter keeps the redirect target when a final progress callback aborts', async () => {
  const controller = new AbortController();
  const promise = new XHRAdapter().send({
    requestURL: 'https://api.test/a',
    method: 'GET',
    headers: {},
    signal: controller.signal,
    onDownloadProgress: (event) => {
      if (event.progress === 1) {
        controller.abort();
      }
    },
  });
  const xhr = lastXHR;
  xhr.status = 200;
  xhr.responseURL = 'https://api.test/b';
  xhr.abort = () => {
    xhr.status = 0;
    xhr.responseURL = '';
  };
  xhr.simulateLoad();

  const response = await promise;

  expect(response.wasRedirectDetected).toBe(true);
  expect(response.detectedRedirectURL).toBe('https://api.test/b');
});

describe('XHRAdapter - maxResponseBytes', () => {
  test('a download passing the limit is aborted and fails as response_too_large with its status and headers', async () => {
    const onDownloadProgress: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/big',
      method: 'GET',
      headers: {},
      maxResponseBytes: 100,
      onDownloadProgress: (event) => {
        onDownloadProgress.push(event.loaded);
      },
    });
    const xhr = lastXHR;
    xhr.status = 503;
    xhr.getAllResponseHeadersResult =
      'content-type: text/plain\r\ncontent-encoding: identity\r\n';
    // As a real XHR does: reset to UNSENT and fire `abort` synchronously.
    xhr.abort = () => {
      xhr.abortCalled = true;
      xhr.status = 0;
      xhr.getAllResponseHeadersResult = '';
      xhr.simulateAbort();
    };

    xhr.simulateDownloadProgress(60, 0);
    // Past the limit, on a body known to carry no coding.
    xhr.simulateDownloadProgress(2000, 0);
    // A late event after the abort changes nothing.
    xhr.simulateDownloadProgress(3000, 0);

    const response = await promise;

    expect(xhr.abortCalled).toBe(true);
    expect(response.status).toBe(503);
    expect(response.headers['content-type']).toBe('text/plain');
    expect(response.body).toBeNull();
    expect(response.isStreamError).toBe(true);
    expect(response.streamErrorCode).toBe('response_too_large');
    expect(response.errorCause?.message).toBe(
      'Response body exceeds maxResponseBytes (100); raise maxResponseBytes',
    );
    // Only the progress under the limit was reported.
    expect(onDownloadProgress).toEqual([60]);
  });

  test('a loaded body over the limit fails as response_too_large', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/big',
      method: 'GET',
      headers: {},
      maxResponseBytes: 4,
    });
    lastXHR.status = 200;
    lastXHR.response = textBody('hello world');
    lastXHR.simulateLoad();

    const response = await promise;

    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.isStreamError).toBe(true);
    expect(response.streamErrorCode).toBe('response_too_large');
  });

  test('a body within the limit, or with Infinity, is delivered', async () => {
    for (const maxResponseBytes of [11, Infinity]) {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/ok',
        method: 'GET',
        headers: {},
        maxResponseBytes,
      });
      lastXHR.status = 200;
      lastXHR.simulateDownloadProgress(11, 11);
      lastXHR.response = textBody('hello world');
      lastXHR.simulateLoad();

      const response = await promise;

      expect(response.isStreamError).toBeUndefined();
      expect(new TextDecoder().decode(response.body as Uint8Array)).toBe(
        'hello world',
      );
    }
  });
});

describe('XHRAdapter - maxResponseBytes with compressed bodies', () => {
  test('a compressed body many times its decoded size on the wire is delivered when it decodes within the limit', async () => {
    const response = await withPageOrigin('https://api.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/stream',
        method: 'GET',
        headers: {},
        maxResponseBytes: 1000,
      });

      lastXHR.readyState = 3;
      lastXHR.status = 200;
      lastXHR.getAllResponseHeadersResult =
        'content-type: text/plain\r\ncontent-encoding: gzip\r\n';
      // Gzip flushed after every byte: 512 decoded bytes arrive as 3,604.
      lastXHR.simulateDownloadProgress(3604, 0);
      lastXHR.response = textBody('x'.repeat(512));
      lastXHR.simulateLoad();
      return await promise;
    });

    expect(lastXHR.abortCalled).toBe(false);
    expect(response.isStreamError).toBeUndefined();
    expect(response.status).toBe(200);
    expect((response.body as Uint8Array).length).toBe(512);
  });

  test('a body known to carry no coding is refused as soon as its bytes pass the limit', async () => {
    const cases: Array<[string, string, string]> = [
      // Same-origin, no `Content-Encoding`: none was applied.
      ['https://api.test', 'https://api.test/big', ''],
      [
        'https://api.test',
        'https://api.test/big',
        'content-encoding: identity\r\n',
      ],
      // Cross-origin, with `Content-Encoding` exposed.
      [
        'https://app.test',
        'https://api.test/big',
        'content-encoding: identity\r\n',
      ],
    ];

    for (const [pageOrigin, requestURL, encodingLine] of cases) {
      const progress: number[] = [];
      const response = await withPageOrigin(pageOrigin, async () => {
        const promise = new XHRAdapter().send({
          requestURL,
          method: 'GET',
          headers: {},
          maxResponseBytes: 1000,
          onDownloadProgress: (event) => {
            progress.push(event.loaded);
          },
        });

        lastXHR.readyState = 3;
        lastXHR.status = 200;
        lastXHR.getAllResponseHeadersResult = `content-type: text/plain\r\n${encodingLine}`;
        lastXHR.simulateDownloadProgress(1000, 0);
        // One byte past the limit, no slack.
        lastXHR.simulateDownloadProgress(1001, 0);
        // Settles the request either way; refused above, this changes nothing.
        lastXHR.response = textBody('x'.repeat(1001));
        lastXHR.simulateLoad();
        return await promise;
      });

      expect(lastXHR.abortCalled).toBe(true);
      expect(response.streamErrorCode).toBe('response_too_large');
      expect(response.status).toBe(200);
      expect(progress).toEqual([1000]);
    }
  });

  test('a compressed body is not cut on its encoded bytes, and is refused at load when it decodes past the limit', async () => {
    const progress: number[] = [];
    const response = await withPageOrigin('https://api.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/x',
        method: 'GET',
        headers: {},
        maxResponseBytes: 1000,
        onDownloadProgress: (event) => {
          progress.push(event.loaded);
        },
      });

      lastXHR.readyState = 3;
      lastXHR.status = 200;
      lastXHR.getAllResponseHeadersResult =
        'content-type: text/plain\r\ncontent-encoding: br, identity\r\n';
      lastXHR.simulateDownloadProgress(5000, 0);
      lastXHR.response = textBody('x'.repeat(1500));
      lastXHR.simulateLoad();
      return await promise;
    });

    expect(lastXHR.abortCalled).toBe(false);
    expect(progress[0]).toBe(5000);
    expect(response.streamErrorCode).toBe('response_too_large');
    expect(response.status).toBe(200);
  });

  test('a cross-origin body whose coding is hidden is not cut mid-download', async () => {
    // A cross-origin page, and a sandboxed one (`'null'`, the same origin as none).
    for (const pageOrigin of ['https://app.test', 'null']) {
      const response = await withPageOrigin(pageOrigin, async () => {
        const promise = new XHRAdapter().send({
          requestURL: 'https://api.test/x',
          method: 'GET',
          headers: {},
          maxResponseBytes: 1000,
        });

        lastXHR.readyState = 3;
        lastXHR.status = 200;
        lastXHR.getAllResponseHeadersResult = 'content-type: text/plain\r\n';
        lastXHR.simulateDownloadProgress(3604, 0);
        lastXHR.response = textBody('x'.repeat(1000));
        lastXHR.simulateLoad();
        return await promise;
      });

      expect(lastXHR.abortCalled).toBe(false);
      expect(response.isStreamError).toBeUndefined();
      expect(response.status).toBe(200);
    }
  });
});

describe('XHRAdapter - maxResponseBytes and the page origin', () => {
  test('with no page origin, an absent Content-Encoding is not taken as none - the runtime may have decoded the body and dropped it', async () => {
    // React Native's Android networking counts bytes off the wire, still gzip, and hands
    // over the body decoded with `Content-Encoding` removed.
    const result = await sendPastLimitWithoutCoding('https://api.test/x');

    expect(result.abortCalled).toBe(false);
    expect(result.streamErrorCode).toBeUndefined();
  });

  test.each([
    [
      'a cross-origin request redirected back to the page origin',
      'https://app.test',
      'https://api.test/x',
      'https://app.test/y',
    ],
    [
      'a same-origin request redirected to another origin',
      'https://api.test',
      'https://api.test/x',
      'https://other.test/y',
    ],
  ])(
    '%s ends at the redirect, not on its bytes',
    async (_label, pageOrigin, requestURL, responseURL) => {
      const result = await withPageOrigin(pageOrigin, async () => {
        return await sendPastLimitWithoutCoding(requestURL, responseURL);
      });

      // Stopped as the redirect is seen, and reported as the redirect, never too large.
      expect(result.abortCalled).toBe(true);
      expect(result.wasRedirectDetected).toBe(true);
      expect(result.streamErrorCode).toBeUndefined();
    },
  );

  test('a redirect is ended as it is seen with its bytes well under the limit', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/x',
      method: 'GET',
      headers: {},
      maxResponseBytes: 1000,
    });
    const xhr = lastXHR;

    // An XHR that reports no change of state: seen at its first progress event.
    xhr.readyState = 3;
    xhr.status = 200;
    xhr.responseURL = 'https://api.test/y';
    xhr.simulateDownloadProgress(10, 0);
    const response = await promise;

    expect(xhr.abortCalled).toBe(true);
    expect(response.wasRedirectDetected).toBe(true);
  });

  test('the page origin is read from location, and from window and self, as a worker or page has it', async () => {
    const location = { href: 'https://api.test/', origin: 'https://api.test' };
    const shapes: Array<[string, unknown]> = [
      // A worker's shape: `location.origin`, no `origin`.
      ['location', location],
      ['window', { origin: 'https://api.test', location }],
      ['self', { location }],
    ];

    for (const [key, value] of shapes) {
      const result = await withGlobal(key, value, async () => {
        return await sendPastLimitWithoutCoding('https://api.test/x');
      });

      // Same-origin, so the absent header is proof: stopped on the way in.
      expect(result.abortCalled).toBe(true);
      expect(result.streamErrorCode).toBe('response_too_large');
    }
  });

  test('the page origin is read from the scope a relative request URL resolves against', async () => {
    // A runtime that shims `window` apart from `globalThis`, each with a `location` of its
    // own: the request URL resolves against `window.location`, and the origin it is
    // compared with is `window`'s too, so a same-origin response is held to the limit.
    const result = await withGlobal(
      'window',
      {
        location: { href: 'https://api.test/app/', origin: 'https://api.test' },
      },
      async () =>
        await withGlobal(
          'location',
          { href: 'https://other.test/', origin: 'https://other.test' },
          async () => {
            const sent = await sendPastLimitWithoutCoding('/x');

            return { ...sent, openedURL: lastXHR.openArgs?.url };
          },
        ),
    );

    expect(result.openedURL).toBe('https://api.test/x');
    expect(result.abortCalled).toBe(true);
    expect(result.streamErrorCode).toBe('response_too_large');
  });

  test('a scope with an origin but no location is not the page', async () => {
    // A shim whose `window` and `globalThis` each carry an `origin` but no
    // `location`, with the page on a `self` of its own: the request URL resolves against
    // `self.location`, the first scope with one, and its origin is read from that scope
    // as well - not from a scope with no page to resolve against, which names another
    // origin.
    const result = await withGlobal(
      'window',
      { origin: 'https://other.test' },
      async () =>
        await withGlobal(
          'origin',
          'https://other.test',
          async () =>
            await withGlobal(
              'self',
              {
                location: {
                  href: 'https://api.test/app/',
                  origin: 'https://api.test',
                },
              },
              async () => {
                const sent = await sendPastLimitWithoutCoding('/x');

                return { ...sent, openedURL: lastXHR.openArgs?.url };
              },
            ),
        ),
    );

    expect(result.openedURL).toBe('https://api.test/x');
    expect(result.abortCalled).toBe(true);
    expect(result.streamErrorCode).toBe('response_too_large');
  });

  test("a sandboxed frame's opaque origin matches no response, whatever its location says", async () => {
    // A sandboxed frame's global has `origin` `'null'` while its `location` still names
    // the URL it was loaded from. The page's origin is the global's, and `'null'` is the
    // origin of nothing: a response from the location's own origin is not taken for a
    // same-origin one, so its bytes are not held to the limit on the way in.
    const result = await withGlobal(
      'location',
      { href: 'https://api.test/frame.html', origin: 'https://api.test' },
      async () =>
        await withGlobal(
          'origin',
          'null',
          async () => await sendPastLimitWithoutCoding('https://api.test/x'),
        ),
    );

    expect(result.abortCalled).toBe(false);
  });
});

/** Runs `fn` with no global `DOMException`, as some runtimes outside a browser have, and restores it. */
async function withoutDOMException<T>(fn: () => Promise<T>): Promise<T> {
  const scope = globalThis as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(scope, 'DOMException');
  delete scope.DOMException;

  try {
    return await fn();
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(scope, 'DOMException', descriptor);
    }
  }
}

/** How `promise` settles within a few event-loop turns: its rejection, or `'pending'`. */
async function settlement(promise: Promise<unknown>): Promise<unknown> {
  return await Promise.race([
    promise.then(
      () => 'resolved',
      (error: unknown) => error,
    ),
    new Promise((resolve) => setTimeout(() => resolve('pending'), 50)),
  ]);
}

describe('XHRAdapter - aborts without DOMException and dropped request headers', () => {
  test('without DOMException, a cancel during the request settles as an AbortError', async () => {
    await withoutDOMException(async () => {
      expect(typeof (globalThis as Record<string, unknown>).DOMException).toBe(
        'undefined',
      );
      const controller = new AbortController();
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        signal: controller.signal,
      });

      controller.abort();
      expect(lastXHR.abortCalled).toBe(true);
      // A real XHR reports a listener's throw and carries on; the fake rethrows it.
      try {
        lastXHR.simulateAbort();
      } catch {
        // The settlement below is what is checked.
      }

      const outcome = await settlement(promise);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).name).toBe('AbortError');
    });
  });

  test('without DOMException, an already-aborted signal rejects as an AbortError', async () => {
    const controller = new AbortController();
    controller.abort();

    await withoutDOMException(async () => {
      const outcome = await settlement(
        new XHRAdapter().send({
          requestURL: 'https://api.test/data',
          method: 'GET',
          headers: {},
          signal: controller.signal,
        }),
      );

      expect((outcome as Error).name).toBe('AbortError');
      expect(
        (outcome as Record<string, unknown>)[
          NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
        ],
      ).toBeUndefined();
    });
  });

  test('without DOMException, a cancel from the 0% upload progress callback rejects as an AbortError', async () => {
    await withoutDOMException(async () => {
      const controller = new AbortController();
      const outcome = await settlement(
        new XHRAdapter().send({
          requestURL: 'https://api.test/data',
          method: 'POST',
          headers: {},
          body: 'payload',
          signal: controller.signal,
          onUploadProgress: () => {
            controller.abort();
          },
        }),
      );

      expect((outcome as Error).name).toBe('AbortError');
      expect(
        (outcome as Record<string, unknown>)[
          NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
        ],
      ).toBeUndefined();
      expect(lastXHR.sentBody).toBeNull();
    });
  });

  test('without DOMException, a browser-fired timeout rejects as an AbortError carrying the timeout flag', async () => {
    await withoutDOMException(async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
      });

      try {
        lastXHR.simulateTimeout();
      } catch {
        // The settlement below is what is checked.
      }

      const outcome = await settlement(promise);
      expect((outcome as Error).name).toBe('AbortError');
      expect(
        (outcome as Record<string, unknown>)[XHR_BROWSER_TIMEOUT_FLAG],
      ).toBe(true);
    });
  });

  test('through the client, a cancel without DOMException ends cancelled', async () => {
    await withoutDOMException(async () => {
      const client = new HTTPClient({
        adapter: new XHRAdapter(),
        baseURL: 'https://api.test',
      });
      const builder = client.get('/data');
      const sending = builder.send();
      await new Promise((resolve) => setTimeout(resolve, 0));
      builder.cancel();
      try {
        lastXHR.simulateAbort();
      } catch {
        // The settlement below is what is checked.
      }

      const outcome = await Promise.race([
        sending,
        new Promise((resolve) => setTimeout(() => resolve('pending'), 50)),
      ]);
      expect(outcome).not.toBe('pending');
      expect((outcome as { isCancelled: boolean }).isCancelled).toBe(true);
      expect(builder.error?.code).toBe('cancelled');
    });
  });

  test("a caller's Content-Length is not sent", async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: { 'Content-Length': '999', 'x-kept': '1' },
      body: 'hi',
    });

    lastXHR.status = 204;
    lastXHR.simulateLoad();
    await promise;

    expect(lastXHR.requestHeaders['content-length']).toBeUndefined();
    expect(lastXHR.requestHeaders['x-kept']).toEqual(['1']);
  });

  test('an empty Cookie value sends no Cookie header', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: { cookie: '', Cookie: [''] },
    });

    lastXHR.status = 204;
    lastXHR.simulateLoad();
    await promise;

    expect(lastXHR.requestHeaders.cookie).toBeUndefined();
  });
});

describe('XHRAdapter - upload listeners', () => {
  /** The listeners registered on the fake XHR's `upload`, by event type. */
  function uploadListenerCount(xhr: FakeXHR): number {
    const handlers = (
      xhr.upload as unknown as { handlers: Record<string, unknown[]> }
    ).handlers;

    return Object.values(handlers).reduce(
      (count, list) => count + list.length,
      0,
    );
  }

  test('a request with no body to send listens on no upload, and still ends with its final upload event', async () => {
    for (const body of [undefined, '', new Uint8Array(0)]) {
      const uploads: Array<{
        loaded: number;
        total: number;
        progress: number;
      }> = [];
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: body === undefined ? 'GET' : 'POST',
        headers: {},
        body,
        onUploadProgress: (event) => {
          uploads.push({
            loaded: event.loaded,
            total: event.total,
            progress: event.progress,
          });
        },
      });

      expect(uploadListenerCount(lastXHR)).toBe(0);

      lastXHR.status = 204;
      lastXHR.simulateLoad();
      await promise;

      expect(uploads).toEqual([
        { loaded: 0, total: 0, progress: 0 },
        { loaded: 0, total: 0, progress: 1 },
      ]);
    }
  });

  test('a request with a body to send listens on its upload', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'hello',
      onUploadProgress: () => {},
    });

    expect(uploadListenerCount(lastXHR)).toBe(2);

    lastXHR.status = 204;
    lastXHR.simulateLoad();
    await promise;
  });

  test('an abort after a redirect the browser followed ends with the final upload event', async () => {
    const controller = new AbortController();
    const uploads: Array<{ loaded: number; progress: number }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/redir',
      method: 'POST',
      headers: {},
      body: 'hello',
      signal: controller.signal,
      onUploadProgress: (event) => {
        uploads.push({ loaded: event.loaded, progress: event.progress });
      },
    });

    lastXHR.readyState = 3;
    lastXHR.status = 200;
    lastXHR.responseURL = 'https://api.test/slow';
    controller.abort();
    lastXHR.simulateAbort();

    const response = await promise;
    expect(response.wasRedirectDetected).toBe(true);
    expect(uploads).toEqual([
      { loaded: 0, progress: 0 },
      { loaded: 5, progress: 1 },
    ]);
  });
});

describe('XHRAdapter - upload listeners without onUploadProgress', () => {
  /** The listeners registered on the fake XHR's `upload`, by event type. */
  function uploadListenerCount(xhr: FakeXHR): number {
    const handlers = (
      xhr.upload as unknown as { handlers: Record<string, unknown[]> }
    ).handlers;

    return Object.values(handlers).reduce(
      (count, list) => count + list.length,
      0,
    );
  }

  test('an adapter driven without onUploadProgress listens on no upload', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'hello',
    });

    expect(uploadListenerCount(lastXHR)).toBe(0);

    lastXHR.status = 204;
    lastXHR.simulateLoad();
    await promise;
  });

  test('a request without onUploadProgress never reads an upload that throws', async () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = class extends (
      FakeXHR
    ) {
      constructor() {
        super();
        Object.defineProperty(this, 'upload', {
          get() {
            throw new Error('upload getter failed');
          },
        });
      }
    };

    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'hello',
    });

    const xhr = FakeXHR.instances[0];
    expect(xhr?.sentBody).toBe('hello');
    if (xhr) {
      xhr.status = 204;
      xhr.simulateLoad();
    }
    expect((await promise).status).toBe(204);
  });

  test('through the client, a bodied request listens on its upload only when it asks for upload progress', async () => {
    const client = new HTTPClient({
      adapter: new XHRAdapter(),
      baseURL: 'https://api.test',
    });

    // No hook: no listener on `upload`, which would make a browser preflight it.
    const plain = client.post('/data').body('hello').send();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(uploadListenerCount(lastXHR)).toBe(0);
    lastXHR.status = 204;
    lastXHR.simulateLoad();
    expect((await plain).status).toBe(204);

    // A hook: listened on, and its events delivered.
    const uploads: Array<{ loaded: number; progress: number }> = [];
    const tracked = client
      .post('/data')
      .body('hello')
      .onUploadProgress((event) => {
        uploads.push({ loaded: event.loaded, progress: event.progress });
      })
      .send();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(uploadListenerCount(lastXHR)).toBe(2);
    lastXHR.simulateUploadProgress(3, 5);
    lastXHR.simulateUploadProgress(5, 5);
    lastXHR.status = 204;
    lastXHR.simulateLoad();
    expect((await tracked).status).toBe(204);

    expect(uploads).toEqual([
      { loaded: 0, progress: 0 },
      { loaded: 3, progress: 0.6 },
      { loaded: 5, progress: 1 },
    ]);
  });
});

describe('XHRAdapter - response header value trimming', () => {
  test('a response header value keeps a trailing 0xA0 byte, trimmed of HTTP whitespace only', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    // `à` in UTF-8 is 0xC3 0xA0, which a header read as latin1 gives as `\u00C3\u00A0`.
    lastXHR.getAllResponseHeadersResult =
      'content-disposition: attachment; filename=\u00C3\u00A0\r\nx-padded:\t value \t\r\n';
    lastXHR.simulateLoad();
    const response = await promise;
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename=\u00C3\u00A0',
    );
    expect(response.headers['x-padded']).toBe('value');
  });
});

describe('XHRAdapter - request body copy', () => {
  test('the bytes it is handed are given to xhr.send() before send() returns, which copies them there', async () => {
    const body = new Uint8Array([1, 2, 3, 4]);
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/upload',
      method: 'POST',
      headers: {},
      body,
    });

    // Read before anything is awaited: the client hands a built-in adapter the request's
    // bytes uncopied, relying on `XMLHttpRequest.send()` copying them as it is called.
    expect(lastXHR.sentBody).toBe(body);

    lastXHR.status = 204;
    lastXHR.simulateLoad();
    expect((await promise).status).toBe(204);
  });
});

describe('XHRAdapter - response header line endings', () => {
  test('response header lines ended with a bare LF are read as CRLF ones are', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
    });
    lastXHR.status = 302;
    lastXHR.responseURL = 'https://api.test/start';
    lastXHR.response = textBody('');
    lastXHR.getAllResponseHeadersResult =
      'content-type: text/plain\nset-cookie: a=1\nset-cookie: b=2\nlocation: /next\n';
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.headers).toEqual({
      'content-type': 'text/plain',
      'set-cookie': ['a=1', 'b=2'],
      location: '/next',
    });
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://api.test/next');
  });
});

describe('XHRAdapter - progress past the declared length', () => {
  test('a download counted past its declared length reports an unknown length, and the final event still fires at load', async () => {
    const downloadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];

    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onDownloadProgress: (e) => downloadEvents.push(e),
    });

    // A gzip body counted decoded against its encoded Content-Length: it reaches the
    // total partway and counts on past it.
    lastXHR.simulateDownloadProgress(5120, 10240);
    lastXHR.simulateDownloadProgress(10240, 10240);
    lastXHR.simulateDownloadProgress(40960, 10240);
    lastXHR.status = 200;
    lastXHR.response = textBody('x'.repeat(40960));
    lastXHR.simulateLoad();
    await promise;

    // The runtime's 100% partway is not reported: the one `progress: 1` is load's.
    expect(downloadEvents).toEqual([
      { loaded: 5120, total: 10240, progress: 0.5 },
      { loaded: 40960, total: 40960, progress: -1 },
      { loaded: 40960, total: 40960, progress: 1 },
    ]);
  });

  test.each(['too large at load', 'an error', 'a cancel'] as const)(
    'a download ending in %s after the runtime reported 100% reports no progress: 1',
    async (ending) => {
      const controller = new AbortController();
      const downloads: number[] = [];
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        maxResponseBytes: 10,
        signal: controller.signal,
        onDownloadProgress: ({ progress }) => {
          downloads.push(progress);
        },
      });
      const xhr = lastXHR;

      xhr.simulateHeadersReceived(200, 'content-encoding: gzip\r\n');
      xhr.readyState = 3;
      xhr.simulateDownloadProgress(4, 4);
      if (ending === 'too large at load') {
        xhr.readyState = 4;
        xhr.response = new ArrayBuffer(20);
        xhr.simulateLoad();
      } else if (ending === 'an error') {
        xhr.simulateNetworkFailure('error');
      } else {
        controller.abort();
        xhr.simulateAbort();
      }
      await promise.catch(() => {});

      expect(downloads).toEqual([]);
    },
  );

  test('a body counted encoded to 100% reports one final event, the body size', async () => {
    const downloads: Array<{ loaded: number; progress: number }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onDownloadProgress: ({ loaded, progress }) => {
        downloads.push({ loaded, progress });
      },
    });

    lastXHR.simulateDownloadProgress(1000, 1000);
    lastXHR.status = 200;
    lastXHR.response = new ArrayBuffer(4000);
    lastXHR.simulateLoad();
    await promise;

    expect(downloads).toEqual([{ loaded: 4000, progress: 1 }]);
  });

  test('an upload counted past its reported total reports an unknown length', async () => {
    const uploadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
    }> = [];

    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'payload',
      onUploadProgress: (e) => uploadEvents.push(e),
    });

    lastXHR.simulateUploadProgress(4, 2);
    lastXHR.status = 200;
    lastXHR.response = textBody('ok');
    lastXHR.simulateLoad();
    await promise;

    expect(uploadEvents).toContainEqual({ loaded: 4, total: 4, progress: -1 });
    expect(uploadEvents.every((e) => e.progress <= 1)).toBe(true);
  });
});

test('a CONNECT is refused as non-retryable before an XHR is opened', async () => {
  const before = FakeXHR.instances.length;

  const outcome = await new XHRAdapter()
    .send({
      requestURL: 'http://example.test/',
      method: 'CONNECT',
      headers: {},
    })
    .then(
      () => undefined,
      (error: unknown) => error as Record<PropertyKey, unknown>,
    );

  expect(outcome).toBeInstanceOf(TypeError);
  expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
  expect(FakeXHR.instances.length).toBe(before);
});

test.each(['load', 'progress'])(
  'an XHR whose response headers cannot be read refuses the send from %s',
  async (eventName) => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://local.test/data',
      method: 'GET',
      headers: {},
      maxResponseBytes: 10,
    });
    const xhr = lastXHR;

    xhr.status = 200;
    xhr.getAllResponseHeaders = () => {
      throw new Error('headers unreadable');
    };

    if (eventName === 'load') {
      xhr.simulateLoad();
    } else {
      xhr.simulateDownloadProgress(11, 0);
    }

    const outcome = (await promise.catch((error: unknown) => error)) as Error &
      Record<string, unknown>;

    expect(outcome[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(xhr.abortCalled).toBe(true);
  },
);

test('a refused read still settles when the abort after it throws', async () => {
  const promise = new XHRAdapter().send({
    requestURL: 'https://local.test/data',
    method: 'GET',
    headers: {},
  });
  const xhr = lastXHR;

  Object.defineProperty(xhr, 'status', {
    get(): never {
      throw new Error('status unreadable');
    },
  });
  xhr.abort = () => {
    throw new Error('abort refused');
  };

  expect(() => {
    xhr.simulateLoad();
  }).not.toThrow();

  const outcome = (await promise.catch((error: unknown) => error)) as Error &
    Record<string, unknown>;

  expect(outcome[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
});

test('an abort() that throws from the signal listener still ends the send as the abort', async () => {
  const controller = new AbortController();
  const promise = new XHRAdapter().send({
    requestURL: 'https://local.test/data',
    method: 'GET',
    headers: {},
    signal: controller.signal,
  });

  lastXHR.abort = () => {
    throw new Error('abort refused');
  };
  controller.abort();

  const outcome = (await promise.catch((error: unknown) => error)) as Error;

  expect(outcome.name).toBe('AbortError');
});

test('a cancel from the final upload event at load ends as the cancel over the answer when abort() throws', async () => {
  const controller = new AbortController();
  const promise = new XHRAdapter().send({
    requestURL: 'https://local.test/data',
    method: 'POST',
    headers: {},
    body: 'x',
    signal: controller.signal,
    onUploadProgress: (event) => {
      if (event.progress === 1) {
        controller.abort();
      }
    },
  });
  const xhr = lastXHR;

  xhr.abort = () => {
    throw new Error('abort refused');
  };
  xhr.readyState = 4;
  xhr.status = 200;
  xhr.simulateLoad();
  const outcome = (await promise.catch((error: unknown) => error)) as Record<
    PropertyKey,
    unknown
  >;

  expect(outcome.name).toBe('AbortError');
  expect(outcome[RESPONSE_STREAM_ABORT_FLAG]).toBe(true);
  expect(outcome[STREAM_ABORT_STATUS_KEY]).toBe(200);
});

test('an XHR that runs on after a refused abort reports nothing once the send has ended', async () => {
  const controller = new AbortController();
  const events: string[] = [];
  const promise = new XHRAdapter().send({
    requestURL: 'https://local.test/data',
    method: 'POST',
    headers: {},
    body: 'abc',
    signal: controller.signal,
    onUploadProgress: (event) => {
      events.push(`upload ${event.progress}`);
    },
    onDownloadProgress: (event) => {
      events.push(`download ${event.progress}`);
    },
  });
  const xhr = lastXHR;

  xhr.abort = () => {
    throw new Error('abort refused');
  };
  controller.abort();

  const outcome = (await promise.catch((error: unknown) => error)) as Error;
  expect(outcome.name).toBe('AbortError');

  events.length = 0;
  xhr.simulateUploadProgress(3, 3);
  xhr.simulateUploadLoad();
  xhr.simulateDownloadProgress(2, 2);
  xhr.status = 200;
  xhr.response = new TextEncoder().encode('ok').buffer;
  xhr.simulateLoad();

  expect(events).toEqual([]);
});

test('a body past the limit whose abort is refused reports nothing more of the transfer', async () => {
  const downloads: number[] = [];
  const promise = new XHRAdapter().send({
    requestURL: 'https://local.test/data',
    method: 'GET',
    headers: {},
    maxResponseBytes: 4,
    onDownloadProgress: (event) => {
      downloads.push(event.progress);
    },
  });
  const xhr = lastXHR;

  xhr.abort = () => {
    throw new Error('abort refused');
  };
  xhr.status = 200;
  xhr.getAllResponseHeadersResult = 'content-encoding: identity\r\n';

  expect(() => {
    xhr.simulateDownloadProgress(10, 0);
  }).not.toThrow();
  expect((await promise).streamErrorCode).toBe('response_too_large');

  // A load within the limit, which would otherwise report its download as complete.
  xhr.simulateDownloadProgress(20, 0);
  xhr.response = new ArrayBuffer(2);
  xhr.simulateLoad();

  expect(downloads).toEqual([]);
});

test('a refused answer still ends the upload with its final event', async () => {
  const uploads: number[] = [];
  const promise = new XHRAdapter().send({
    requestURL: 'https://local.test/data',
    method: 'POST',
    headers: {},
    body: 'abc',
    onUploadProgress: (event) => {
      uploads.push(event.progress);
    },
  });
  const xhr = lastXHR;

  xhr.status = 200;
  xhr.getAllResponseHeaders = () => {
    throw new Error('headers unreadable');
  };
  xhr.simulateLoad();

  await promise.catch(() => {});

  expect(uploads).toEqual([0, 1]);
});

test('a cancel from the 0% upload callback ends the send as the abort when abort() throws', async () => {
  const controller = new AbortController();
  const realAbort = Object.getOwnPropertyDescriptor(FakeXHR.prototype, 'abort');
  FakeXHR.prototype.abort = () => {
    throw new Error('abort refused');
  };

  try {
    const outcome = (await new XHRAdapter()
      .send({
        requestURL: 'https://local.test/data',
        method: 'POST',
        headers: {},
        body: 'abc',
        signal: controller.signal,
        onUploadProgress: () => {
          controller.abort();
        },
      })
      .catch((error: unknown) => error)) as Error;

    expect(outcome.name).toBe('AbortError');
  } finally {
    if (realAbort) {
      Object.defineProperty(FakeXHR.prototype, 'abort', realAbort);
    }
  }
});

describe('XHRAdapter - an answer that fails after its headers', () => {
  test.each(['error', 'timeout'] as const)(
    'a %s after the headers ends with the real status, not retried as a network failure',
    async (type) => {
      const client = new HTTPClient({
        adapter: new XHRAdapter(),
        baseURL: 'https://api.test',
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
      });
      const before = FakeXHR.instances.length;
      const builder = client.get('/data');
      const sending = builder.send();
      await new Promise((resolve) => setTimeout(resolve, 0));

      lastXHR.simulateHeadersReceived(200, 'x-answer: yes\r\n');
      lastXHR.simulateNetworkFailure(type);
      const response = await sending;

      expect(FakeXHR.instances.length - before).toBe(1);
      expect(builder.error?.code).toBe('stream_response_error');
      expect(response.status).toBe(200);
      expect(response.headers['x-answer']).toBe('yes');
      expect(response.isTimeout).toBe(type === 'timeout');
    },
  );

  test.each(['error', 'timeout'] as const)(
    'a %s before any headers is still a network failure, with no upload end',
    async (type) => {
      const uploads: number[] = [];
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'POST',
        headers: {},
        body: 'abc',
        onUploadProgress: (event) => {
          uploads.push(event.progress);
        },
      });

      lastXHR.simulateNetworkFailure(type);
      const outcome = (await promise.catch((error: unknown) => error)) as {
        status?: number;
        isTransportError?: boolean;
        name?: string;
      };

      if (type === 'error') {
        expect(outcome.status).toBe(0);
        expect(outcome.isTransportError).toBe(true);
      } else {
        expect(outcome.name).toBe('AbortError');
        expect(
          (outcome as Record<string, unknown>)[RESPONSE_STREAM_ABORT_FLAG],
        ).toBeUndefined();
      }
      expect(uploads).toEqual([0]);
    },
  );

  test('upload progress the browser reports after an early answer is dropped', async () => {
    const uploads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'x'.repeat(10),
      onUploadProgress: (event) => {
        uploads.push(event.progress);
      },
    });

    lastXHR.simulateUploadProgress(3, 10);
    lastXHR.simulateHeadersReceived(413);
    lastXHR.simulateUploadProgress(6, 10);
    lastXHR.readyState = 4;
    lastXHR.simulateLoad();
    await promise;

    expect(uploads).toEqual([0, 0.3, 1]);
  });

  test('an error after the browser followed a redirect reports the redirect', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
    });

    lastXHR.responseURL = 'https://api.test/elsewhere';
    lastXHR.simulateHeadersReceived(200);
    lastXHR.simulateNetworkFailure('error');
    const response = await promise;

    expect(response.status).toBe(0);
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://api.test/elsewhere');
  });

  test('the upload ends as the headers arrive, before any download progress', async () => {
    const events: string[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: '',
      onUploadProgress: (event) => {
        events.push(`upload ${event.progress}`);
      },
      onDownloadProgress: (event) => {
        events.push(`download ${event.progress}`);
      },
    });

    lastXHR.simulateHeadersReceived(200);
    lastXHR.readyState = 3;
    lastXHR.simulateDownloadProgress(5, 10);
    lastXHR.readyState = 4;
    lastXHR.response = new ArrayBuffer(10);
    lastXHR.simulateLoad();
    await promise;

    expect(events).toEqual([
      'upload 0',
      'upload 1',
      'download 0.5',
      'download 1',
    ]);
  });

  test('a cancel after the headers still ends the upload', async () => {
    const controller = new AbortController();
    const uploads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: '',
      signal: controller.signal,
      onUploadProgress: (event) => {
        uploads.push(event.progress);
      },
    });

    // An XHR that reports no state change, so only the abort sees the answer.
    lastXHR.readyState = 3;
    lastXHR.status = 200;
    controller.abort();
    lastXHR.simulateAbort();
    await promise.catch(() => {});

    expect(uploads).toEqual([0, 1]);
  });
});

describe('XHRAdapter - the answer read once', () => {
  test('an abort after the headers keeps them when a later read would throw', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });
    const xhr = lastXHR;

    xhr.simulateHeadersReceived(200, 'x-answer: yes\r\n');
    xhr.readyState = 3;
    xhr.getAllResponseHeaders = () => {
      throw new Error('headers unreadable');
    };
    controller.abort();
    xhr.simulateAbort();

    const outcome = (await promise.catch((error: unknown) => error)) as Record<
      string,
      unknown
    >;

    expect(outcome[RESPONSE_STREAM_ABORT_FLAG]).toBe(true);
  });

  test('an abort the signal did not make keeps an answer already in', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });
    const xhr = lastXHR;

    xhr.simulateHeadersReceived(200);
    xhr.readyState = 4;
    xhr.status = 0;
    xhr.simulateAbort();

    const outcome = (await promise.catch((error: unknown) => error)) as Error &
      Record<string, unknown>;

    expect(outcome.name).toBe('AbortError');
    expect(outcome[RESPONSE_STREAM_ABORT_FLAG]).toBe(true);
  });

  test('a redirect the browser followed is reported when its headers cannot be read', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
    });
    const xhr = lastXHR;

    xhr.status = 200;
    xhr.responseURL = 'https://api.test/elsewhere';
    xhr.getAllResponseHeaders = () => {
      throw new Error('headers unreadable');
    };
    xhr.simulateLoad();
    const response = await promise;

    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://api.test/elsewhere');
  });

  test('an upload load that throws after an early answer leaves the answer be', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      onUploadProgress: () => {},
    });
    const xhr = lastXHR;

    xhr.simulateHeadersReceived(413);
    expect(() => {
      xhr.upload.dispatch('load', {
        get loaded(): number {
          throw new Error('loaded unreadable');
        },
        total: 3,
        lengthComputable: true,
      });
    }).not.toThrow();
    xhr.readyState = 4;
    xhr.simulateLoad();

    expect((await promise).status).toBe(413);
  });

  test('through the client, an abort the signal did not make after the headers is a stream error', async () => {
    const client = new HTTPClient({
      adapter: new XHRAdapter(),
      baseURL: 'https://api.test',
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
    });
    const before = FakeXHR.instances.length;
    const builder = client.get('/data');
    const sending = builder.send();
    await new Promise((resolve) => setTimeout(resolve, 0));

    lastXHR.simulateHeadersReceived(503, 'x-answer: yes\r\n');
    lastXHR.readyState = 4;
    lastXHR.status = 0;
    lastXHR.simulateAbort();
    const response = await sending;

    expect(FakeXHR.instances.length - before).toBe(1);
    expect(builder.error?.code).toBe('stream_response_error');
    expect(response.status).toBe(503);
    expect(response.isCancelled).toBe(false);
  });

  test('an upload progress event that throws when read refuses the send', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      onUploadProgress: () => {},
    });
    const xhr = lastXHR;

    expect(() => {
      xhr.upload.dispatch('progress', {
        get loaded(): number {
          throw new Error('loaded unreadable');
        },
        total: 3,
        lengthComputable: true,
      });
    }).not.toThrow();

    const outcome = (await promise.catch((error: unknown) => error)) as Record<
      string,
      unknown
    >;

    expect(outcome[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(xhr.abortCalled).toBe(true);
  });
});

describe('XHRAdapter - a download counted encoded, and an XHR with no state changes', () => {
  test('the final download event is the body size after a compressed body counted encoded', async () => {
    const downloads: Array<{ loaded: number; progress: number }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onDownloadProgress: ({ loaded, progress }) => {
        downloads.push({ loaded, progress });
      },
    });
    const xhr = lastXHR;

    xhr.simulateHeadersReceived(200, 'content-encoding: gzip\r\n');
    xhr.readyState = 3;
    xhr.simulateDownloadProgress(500, 1000);
    xhr.simulateDownloadProgress(1000, 1000);
    xhr.readyState = 4;
    xhr.response = new ArrayBuffer(5000);
    xhr.simulateLoad();
    await promise;

    expect(downloads.at(-1)).toEqual({ loaded: 5000, progress: 1 });
  });

  test('a body reported whole is not reported again', async () => {
    const downloads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      onDownloadProgress: ({ loaded }) => {
        downloads.push(loaded);
      },
    });
    const xhr = lastXHR;

    xhr.simulateHeadersReceived(200);
    xhr.readyState = 3;
    xhr.simulateDownloadProgress(10, 10);
    xhr.readyState = 4;
    xhr.response = new ArrayBuffer(10);
    xhr.simulateLoad();
    await promise;

    expect(downloads).toEqual([10]);
  });

  test('an XHR with no state changes ends the upload before its first download event', async () => {
    const events: string[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'hello',
      onUploadProgress: (event) => {
        events.push(`upload ${event.progress}`);
      },
      onDownloadProgress: (event) => {
        events.push(`download ${event.progress}`);
      },
    });
    const xhr = lastXHR;

    xhr.readyState = 3;
    xhr.status = 200;
    xhr.simulateDownloadProgress(5, 10);
    xhr.readyState = 4;
    xhr.response = new ArrayBuffer(10);
    xhr.simulateLoad();
    await promise;

    expect(events).toEqual([
      'upload 0',
      'upload 1',
      'download 0.5',
      'download 1',
    ]);
  });

  test('a header read that throws until the body is in does not fail the download', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });
    const xhr = lastXHR;
    const readHeaders = xhr.getAllResponseHeaders.bind(xhr);

    xhr.status = 200;
    xhr.getAllResponseHeaders = () => {
      if (xhr.readyState < 4) {
        throw new Error('not yet');
      }
      return readHeaders();
    };
    xhr.readyState = 3;
    xhr.simulateDownloadProgress(2, 0);
    xhr.readyState = 4;
    xhr.response = new ArrayBuffer(2);
    xhr.simulateLoad();

    expect((await promise).status).toBe(200);
  });

  test('an XHR with no state changes keeps the answer its download reported through an error', async () => {
    const uploads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'hello',
      onUploadProgress: (event) => {
        uploads.push(event.progress);
      },
    });
    const xhr = lastXHR;

    xhr.readyState = 3;
    xhr.status = 200;
    xhr.simulateDownloadProgress(5, 0);
    xhr.simulateNetworkFailure('error');
    const response = await promise;

    expect(response.status).toBe(200);
    expect(response.streamErrorCode).toBe('stream_response_error');
    expect(uploads).toEqual([0, 1]);
  });
});

describe('XHRAdapter - a cancel from the final upload event on an XHR whose abort fires at once', () => {
  test.each(['progress', 'load'] as const)(
    'from %s, no download callback follows the end of the send',
    async (eventName) => {
      const controller = new AbortController();
      const events: string[] = [];
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'POST',
        headers: {},
        body: 'abc',
        signal: controller.signal,
        onUploadProgress: (event) => {
          events.push(`upload ${event.progress}`);
          if (event.progress === 1) {
            controller.abort();
          }
        },
        onDownloadProgress: (event) => {
          events.push(`download ${event.progress}`);
        },
      });
      const xhr = lastXHR;

      // A shim with no state changes, whose `abort()` fires `abort` at once.
      xhr.abort = () => {
        xhr.simulateAbort();
      };
      xhr.status = 200;
      if (eventName === 'progress') {
        xhr.readyState = 3;
        xhr.simulateDownloadProgress(3, 0);
      } else {
        xhr.readyState = 4;
        xhr.response = new ArrayBuffer(3);
        xhr.simulateLoad();
      }

      const outcome = await promise.then(
        (response) => `resolved ${response.status}`,
        (error: unknown) => `rejected ${(error as Error).name}`,
      );
      events.push(outcome);

      expect(events).toEqual(['upload 0', 'upload 1', 'rejected AbortError']);
    },
  );
});

describe('XHRAdapter - shims, early cancels and odd sizes', () => {
  test('an XHR with no responseURL reports no redirect, and its headers', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });
    const xhr = lastXHR as unknown as Record<string, unknown>;

    xhr.responseURL = undefined;
    xhr.status = 200;
    xhr.response = new ArrayBuffer(2);
    lastXHR.getAllResponseHeadersResult = 'x-a: 1\r\n';
    lastXHR.simulateLoad();
    const response = await promise;

    expect(response.status).toBe(200);
    expect(response.wasRedirectDetected).toBe(false);
    expect(response.headers['x-a']).toBe('1');
  });

  test('a body past the limit is judged by the URL its answer was read with', async () => {
    const response = await withPageOrigin('https://api.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
      });
      const xhr = lastXHR;
      let urlReads = 0;

      // A shim whose `responseURL` can be read once.
      Object.defineProperty(xhr, 'responseURL', {
        get() {
          urlReads++;
          if (urlReads > 1) {
            throw new Error('responseURL read again');
          }
          return 'https://api.test/data';
        },
      });
      xhr.readyState = 3;
      xhr.status = 200;
      xhr.simulateDownloadProgress(10, 0);
      return await promise;
    });

    expect(response.status).toBe(200);
    expect(response.streamErrorCode).toBe('response_too_large');
  });

  test('a signal that reads aborted without telling its listeners gets no upload start', async () => {
    const uploads: number[] = [];
    // Aborted as the listener goes on, without calling it.
    const signal = {
      aborted: false,
      addEventListener() {
        signal.aborted = true;
      },
      removeEventListener() {},
    };

    const outcome = (await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/data',
        method: 'POST',
        headers: {},
        body: 'abc',
        signal: signal as unknown as AbortSignal,
        onUploadProgress: (event) => {
          uploads.push(event.progress);
        },
      })
      .catch((error: unknown) => error)) as Error;

    expect(outcome.name).toBe('AbortError');
    expect(uploads).toEqual([]);
    expect(lastXHR.sentBody).toBeNull();
  });

  test('a signal whose aborted getter throws once the request is prepared is refused with no upload start', async () => {
    const uploads: number[] = [];
    let reads = 0;
    const signal = {
      get aborted(): boolean {
        reads++;
        if (reads > 1) {
          throw new Error('aborted unreadable');
        }
        return false;
      },
      addEventListener() {},
      removeEventListener() {},
    };

    const outcome = (await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/data',
        method: 'POST',
        headers: {},
        body: 'abc',
        signal: signal as unknown as AbortSignal,
        onUploadProgress: (event) => {
          uploads.push(event.progress);
        },
      })
      .catch((error: unknown) => error)) as Record<string, unknown>;

    expect(outcome[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(uploads).toEqual([]);
    expect(lastXHR.sentBody).toBeNull();
  });

  test('a signal that calls its listener as it is added leaves none behind', async () => {
    const listeners = new Set<() => void>();
    const signal = {
      aborted: false,
      addEventListener(_type: string, listener: () => void) {
        listeners.add(listener);
        signal.aborted = true;
        listener();
      },
      removeEventListener(_type: string, listener: () => void) {
        listeners.delete(listener);
      },
    };

    const outcome = (await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        signal: signal as unknown as AbortSignal,
      })
      .catch((error: unknown) => error)) as Error;

    expect(outcome.name).toBe('AbortError');
    expect(listeners.size).toBe(0);
  });

  test('a cancel from the final upload event of a body refused as too large ends as the cancel', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      maxResponseBytes: 4,
      signal: controller.signal,
      onUploadProgress: (event) => {
        if (event.progress === 1) {
          controller.abort();
        }
      },
    });
    const xhr = lastXHR;
    const readHeaders = xhr.getAllResponseHeaders.bind(xhr);
    let headerReads = 0;

    // A shim whose first header read fails, and whose abort() fires at once.
    xhr.getAllResponseHeaders = () => {
      headerReads++;
      if (headerReads === 1) {
        throw new Error('not yet');
      }
      return readHeaders();
    };
    xhr.abort = () => {
      xhr.simulateAbort();
    };
    xhr.readyState = 3;
    xhr.status = 200;
    xhr.getAllResponseHeadersResult = 'content-encoding: identity\r\n';
    xhr.simulateDownloadProgress(10, 0);

    const outcome = (await promise.catch((error: unknown) => error)) as Error;

    expect(outcome.name).toBe('AbortError');
  });
});

describe('XHRAdapter - totals, listener removal and a send cancelled as it throws', () => {
  test('an upload total the runtime marks not computable does not reach the final event', async () => {
    const uploads: Array<{ loaded: number; total: number }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      onUploadProgress: ({ loaded, total }) => {
        uploads.push({ loaded, total });
      },
    });
    const xhr = lastXHR;

    xhr.upload.dispatch('progress', {
      loaded: 3,
      total: 1_000_000,
      lengthComputable: false,
    });
    xhr.status = 200;
    xhr.simulateLoad();
    await promise;

    expect(uploads.at(-1)).toEqual({ loaded: 3, total: 3 });
  });

  test('the abort listener leaves the signal as the send settles, with no loadend', async () => {
    const listeners = new Set<unknown>();
    const signal = {
      aborted: false,
      addEventListener(_type: string, listener: unknown) {
        listeners.add(listener);
      },
      removeEventListener(_type: string, listener: unknown) {
        listeners.delete(listener);
      },
    };
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal: signal as unknown as AbortSignal,
    });

    expect(listeners.size).toBe(1);
    lastXHR.status = 200;
    lastXHR.simulateLoad();
    await promise;

    expect(listeners.size).toBe(0);
  });

  test("a send that throws is refused in the adapter's words, without the runtime's error", async () => {
    const realSend = Object.getOwnPropertyDescriptor(FakeXHR.prototype, 'send');
    FakeXHR.prototype.send = () => {
      throw new Error('could not send https://api.test/data?token=secret');
    };

    try {
      const outcome = (await new XHRAdapter()
        .send({
          requestURL: 'https://api.test/data?token=secret',
          method: 'GET',
          headers: {},
        })
        .catch((error: unknown) => error)) as Error;

      expect(outcome.message).toBe(
        'XHRAdapter could not send the request: the runtime refused it',
      );
      expect(JSON.stringify(outcome.cause ?? null)).not.toContain('secret');
      expect(
        String((outcome.cause as Error | undefined)?.message),
      ).not.toContain('secret');
    } finally {
      if (realSend) {
        Object.defineProperty(FakeXHR.prototype, 'send', realSend);
      }
    }
  });

  test('a send that throws as the request is cancelled ends as the cancel', async () => {
    const controller = new AbortController();
    const realSend = Object.getOwnPropertyDescriptor(FakeXHR.prototype, 'send');
    FakeXHR.prototype.send = () => {
      controller.abort();
      throw new Error('send refused');
    };

    try {
      const outcome = (await new XHRAdapter()
        .send({
          requestURL: 'https://api.test/data',
          method: 'GET',
          headers: {},
          signal: controller.signal,
        })
        .catch((error: unknown) => error)) as Error;

      expect(outcome.name).toBe('AbortError');
    } finally {
      if (realSend) {
        Object.defineProperty(FakeXHR.prototype, 'send', realSend);
      }
    }
  });
});

describe('XHRAdapter - a redirect seen at the headers, and a cancel once the response is done', () => {
  test('a redirect the browser followed ends the send at its headers, downloading nothing', async () => {
    const downloads: Array<{ loaded: number; progress: number }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
      onDownloadProgress: ({ loaded, progress }) => {
        downloads.push({ loaded, progress });
      },
    });
    const xhr = lastXHR;

    xhr.responseURL = 'https://api.test/elsewhere';
    xhr.simulateHeadersReceived(200);
    const response = await promise;

    expect(response.wasRedirectDetected).toBe(true);
    expect(xhr.abortCalled).toBe(true);
    // Whatever the page goes on to report reaches no one.
    xhr.readyState = 3;
    xhr.simulateDownloadProgress(50_000, 0);
    expect(downloads).toEqual([{ loaded: 0, progress: 1 }]);
  });

  test('a cancel from a download event fired once the response is done, as Chromium fires its last, ends as the cancel over the answer', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal: controller.signal,
      onDownloadProgress: () => {
        controller.abort();
      },
    });
    const xhr = lastXHR;

    // `abort()` on a finished XHR resets it and fires nothing, as the standard has it.
    xhr.abort = () => {
      xhr.abortCalled = true;
      xhr.readyState = 0;
      xhr.status = 0;
      xhr.response = null;
    };
    xhr.simulateHeadersReceived(200);
    xhr.readyState = 4;
    xhr.response = new ArrayBuffer(5);
    xhr.simulateDownloadProgress(5, 0);
    xhr.simulateLoad();
    const outcome = (await promise.catch((error: unknown) => error)) as Record<
      PropertyKey,
      unknown
    >;

    // Not reset by `abort()` first, so the cancel carries the real status out.
    expect(xhr.abortCalled).toBe(false);
    expect(outcome.name).toBe('AbortError');
    expect(outcome[STREAM_ABORT_STATUS_KEY]).toBe(200);
  });

  test('a download cancelled from its last progress event reports no completion', async () => {
    const controller = new AbortController();
    const downloads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal: controller.signal,
      onDownloadProgress: ({ progress }) => {
        downloads.push(progress);
        controller.abort();
      },
    });
    const xhr = lastXHR;

    xhr.simulateHeadersReceived(200);
    xhr.readyState = 4;
    xhr.response = new ArrayBuffer(5);
    xhr.simulateDownloadProgress(5, 0);
    xhr.simulateLoad();
    await promise.catch(() => undefined);

    expect(downloads).toEqual([-1]);
  });
});

describe('XHRAdapter - one way to end at a followed redirect, and a hidden timeout tag', () => {
  test('a redirect first seen by a cancel is reported, with no download completion', async () => {
    const controller = new AbortController();
    const downloads: Array<{ loaded: number; progress: number }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
      signal: controller.signal,
      onDownloadProgress: ({ loaded, progress }) => {
        downloads.push({ loaded, progress });
      },
    });
    const xhr = lastXHR;

    // An XHR that reports no change of state: the abort is the first to read the answer.
    xhr.readyState = 3;
    xhr.status = 200;
    xhr.responseURL = 'https://api.test/elsewhere';
    controller.abort();
    xhr.simulateAbort();
    const response = await promise;

    expect(response.wasRedirectDetected).toBe(true);
    // The client sorts the redirect from the cancel; a cancelled download completes for no one.
    expect(downloads).toEqual([]);
  });

  test('a redirect first seen by an error after a cancel at done is reported, with no download completion', async () => {
    const controller = new AbortController();
    const downloads: Array<{ loaded: number; progress: number }> = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
      signal: controller.signal,
      onDownloadProgress: ({ loaded, progress }) => {
        downloads.push({ loaded, progress });
      },
    });
    const xhr = lastXHR;

    xhr.readyState = 4;
    xhr.status = 200;
    xhr.responseURL = 'https://api.test/elsewhere';
    controller.abort();
    for (const handler of (
      xhr as unknown as {
        handlers: Record<string, Array<(e: unknown) => void>>;
      }
    ).handlers['error'] ?? []) {
      handler(new Event('error'));
    }
    const response = await promise;

    expect(response.wasRedirectDetected).toBe(true);
    // The client sorts the redirect from the cancel; a cancelled download completes for no one.
    expect(downloads).toEqual([]);
  });

  test('a redirect first seen by the size limit ends its download at 0 bytes', async () => {
    const downloads: Array<{ loaded: number; progress: number }> = [];
    const response = await withPageOrigin('https://api.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
        onDownloadProgress: ({ loaded, progress }) => {
          downloads.push({ loaded, progress });
        },
      });
      const xhr = lastXHR;

      // Read only once the bytes pass the limit: before then the XHR reports no answer.
      xhr.readyState = 1;
      xhr.status = 0;
      xhr.responseURL = 'https://api.test/elsewhere';
      xhr.simulateDownloadProgress(10, 0);
      return await promise;
    });

    expect(response.wasRedirectDetected).toBe(true);
    expect(downloads).toEqual([{ loaded: 0, progress: 1 }]);
  });

  test('a redirect to a 205 first seen by the size limit is reported as the redirect', async () => {
    const downloads: Array<{ loaded: number; progress: number }> = [];
    const response = await withPageOrigin('https://api.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/start',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
        onDownloadProgress: ({ loaded, progress }) => {
          downloads.push({ loaded, progress });
        },
      });
      const xhr = lastXHR;

      // Read only once the bytes pass the limit: before then the XHR reports no answer.
      xhr.readyState = 1;
      xhr.status = 205;
      xhr.responseURL = 'https://api.test/elsewhere';
      xhr.simulateDownloadProgress(10, 0);
      return await promise;
    });

    expect(response.wasRedirectDetected).toBe(true);
    expect(response.status).toBe(0);
    expect(downloads).toEqual([{ loaded: 0, progress: 1 }]);
  });

  test("a browser-fired timeout's tag is kept out of a serialized error", async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
    });

    lastXHR.simulateHeadersReceived(200);
    lastXHR.simulateNetworkFailure('timeout');
    const outcome = (await promise.catch((error: unknown) => error)) as Record<
      string,
      unknown
    >;

    expect(outcome[XHR_BROWSER_TIMEOUT_FLAG]).toBe(true);
    expect(Object.keys(outcome)).not.toContain(XHR_BROWSER_TIMEOUT_FLAG);
  });
});

describe('XHRAdapter - a cancel at a followed redirect, and a body declared past the limit', () => {
  test('a cancel from the final upload event at a followed redirect reports no download completion', async () => {
    const controller = new AbortController();
    const events: string[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'POST',
      headers: {},
      body: 'abc',
      signal: controller.signal,
      onUploadProgress: (event) => {
        events.push(`upload ${event.progress}`);
        if (event.progress === 1) {
          controller.abort();
        }
      },
      onDownloadProgress: (event) => {
        events.push(`download ${event.progress}`);
      },
    });
    const xhr = lastXHR;

    // An `abort()` that fires `abort` at once, as a browser's does once the headers are in.
    xhr.abort = () => {
      xhr.simulateAbort();
    };
    xhr.responseURL = 'https://api.test/elsewhere';
    xhr.simulateHeadersReceived(200);
    const response = await promise;

    // The redirect, for the client to sort from the cancel, as a cancel over any answer.
    expect(response.wasRedirectDetected).toBe(true);
    expect(events).toEqual(['upload 0', 'upload 1']);
  });

  test('a body with an identity Content-Encoding whose Content-Length is past the limit is refused as its headers arrive', async () => {
    const response = await withPageOrigin('https://api.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
      });

      // A browser shows the URL with the headers.
      lastXHR.responseURL = 'https://api.test/data';
      lastXHR.simulateHeadersReceived(
        200,
        'content-encoding: identity\r\ncontent-length: 10\r\n',
      );
      expect(lastXHR.abortCalled).toBe(true);
      return await promise;
    });

    expect(response.status).toBe(200);
    expect(response.streamErrorCode).toBe('response_too_large');
  });

  test.each([
    [
      'a compressed body',
      'GET',
      200,
      'content-encoding: gzip\r\ncontent-length: 10\r\n',
    ],
    // A service worker can forward a decoded cross-origin body under its encoded length,
    // the coding hidden: same-origin, it is measured by its bytes instead.
    [
      'a same-origin body with no Content-Encoding',
      'GET',
      200,
      'content-length: 10\r\n',
    ],
    ['a HEAD answer', 'HEAD', 200, 'content-length: 10\r\n'],
    ['a 304', 'GET', 304, 'content-length: 10\r\n'],
    ['a body within the limit', 'GET', 200, 'content-length: 4\r\n'],
    // Lines that disagree declare no length: the body is measured instead.
    [
      'a body whose Content-Length lines disagree',
      'GET',
      200,
      'content-length: 10\r\nContent-Length: 1\r\n',
    ],
    // The chunks frame the body, not the length (RFC 9112 §6.3).
    [
      'a chunked body',
      'GET',
      200,
      'transfer-encoding: chunked\r\ncontent-length: 10\r\n',
    ],
  ] as const)(
    '%s is not refused on its Content-Length',
    async (_label, method, status, headers) => {
      await withPageOrigin('https://api.test', async () => {
        const promise = new XHRAdapter().send({
          requestURL: 'https://api.test/data',
          method,
          headers: {},
          maxResponseBytes: 4,
        });

        // A browser shows the URL with the headers, so a refusal would come at once.
        lastXHR.responseURL = 'https://api.test/data';
        lastXHR.simulateHeadersReceived(status, headers);
        expect(lastXHR.abortCalled).toBe(false);

        lastXHR.readyState = 4;
        lastXHR.response = new ArrayBuffer(0);
        lastXHR.simulateLoad();
        await promise;
      });
    },
  );

  test('a same-origin body with no Content-Encoding declared past the limit stops once its bytes pass it', async () => {
    const response = await withPageOrigin('https://api.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
      });

      lastXHR.responseURL = 'https://api.test/data';
      lastXHR.simulateHeadersReceived(200, 'content-length: 10\r\n');
      expect(lastXHR.abortCalled).toBe(false);
      lastXHR.simulateDownloadProgress(5, 10);
      expect(lastXHR.abortCalled).toBe(true);
      return await promise;
    });

    expect(response.status).toBe(200);
    expect(response.streamErrorCode).toBe('response_too_large');
  });

  test('a cross-origin body with no exposed coding is not refused on its Content-Length', async () => {
    await withPageOrigin('https://app.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
      });

      // A browser shows the URL with the headers, so a refusal would come at once.
      lastXHR.responseURL = 'https://api.test/data';
      lastXHR.simulateHeadersReceived(200, 'content-length: 10\r\n');
      expect(lastXHR.abortCalled).toBe(false);

      lastXHR.readyState = 4;
      lastXHR.response = new ArrayBuffer(0);
      lastXHR.simulateLoad();
      await promise;
    });
  });
});

describe('XHRAdapter - the final upload event on an error after the answer', () => {
  test('a cancel at done ends the upload, then the send as the cancel over the answer, before an error', async () => {
    const controller = new AbortController();
    const uploads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      signal: controller.signal,
      onUploadProgress: ({ progress }) => uploads.push(progress),
    });
    const xhr = lastXHR;

    // A shim with no state changes, done, cancelled before its `error` is dispatched.
    xhr.readyState = 4;
    xhr.status = 200;
    controller.abort();
    xhr.simulateError();
    const outcome = (await promise.catch((error: unknown) => error)) as Record<
      PropertyKey,
      unknown
    >;

    expect(outcome.name).toBe('AbortError');
    expect(outcome[STREAM_ABORT_STATUS_KEY]).toBe(200);
    expect(uploads).toEqual([0, 1]);
  });

  test('an answer first read for the size limit ends the upload when an error follows', async () => {
    const uploads: number[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      maxResponseBytes: 4,
      onUploadProgress: ({ progress }) => uploads.push(progress),
    });
    const xhr = lastXHR;

    // Headers that cannot be read as the progress event comes in, and can once it is past
    // the limit.
    let reads = 0;
    xhr.getAllResponseHeaders = () => {
      reads += 1;
      if (reads === 1) {
        throw new Error('not yet');
      }
      return 'content-encoding: gzip\r\n';
    };
    xhr.readyState = 3;
    xhr.status = 200;
    xhr.simulateDownloadProgress(10, 0);
    xhr.simulateError();
    const response = await promise;

    expect(response.streamErrorCode).toBe('stream_response_error');
    expect(uploads).toEqual([0, 1]);
  });
});

describe('XHRAdapter - a cancel while send() reads the body', () => {
  test('stops the request and ends it as the cancel', async () => {
    const controller = new AbortController();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own receiver, and put back after
    const originalSend = FakeXHR.prototype.send;
    // A body conversion that runs the caller's code, which cancels: before the XHR is
    // marked sent, so its `abort()` fires no event.
    FakeXHR.prototype.send = function (this: FakeXHR, body) {
      controller.abort();
      // That `abort()` did nothing: the request was not sent yet.
      this.abortCalled = false;
      originalSend.call(this, body);
    };

    try {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'POST',
        headers: {},
        body: 'abc',
        signal: controller.signal,
      });
      const outcome = await Promise.race([
        promise.then(
          () => 'resolved',
          (error: unknown) => `rejected ${(error as Error).name}`,
        ),
        new Promise((resolve) => setTimeout(() => resolve('pending'), 20)),
      ]);

      expect(outcome).toBe('rejected AbortError');
      // Stopped once it was sent.
      expect(lastXHR.abortCalled).toBe(true);
    } finally {
      FakeXHR.prototype.send = originalSend;
    }
  });
});

describe('XHRAdapter - a cancel during a send() that completes the response', () => {
  test('ends as the cancel over the answer, not reset by abort() first', async () => {
    const controller = new AbortController();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own receiver, and put back after
    const originalSend = FakeXHR.prototype.send;
    // An XHR outside a browser that completes within `send()`, where the caller cancels.
    FakeXHR.prototype.send = function (this: FakeXHR, body) {
      originalSend.call(this, body);
      this.readyState = 4;
      this.status = 200;
      this.response = new ArrayBuffer(3);
      controller.abort();
    };

    try {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        signal: controller.signal,
      });
      expect(lastXHR.abortCalled).toBe(false);

      lastXHR.simulateLoad();
      const outcome = (await promise.catch(
        (error: unknown) => error,
      )) as Record<PropertyKey, unknown>;

      expect(outcome.name).toBe('AbortError');
      expect(outcome[STREAM_ABORT_STATUS_KEY]).toBe(200);
    } finally {
      FakeXHR.prototype.send = originalSend;
    }
  });
});

describe('XHRAdapter - a cancel once a failure has set the state to done', () => {
  test('ends as the cancel, not as a network failure', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      signal: controller.signal,
    });
    const xhr = lastXHR;

    // The failure's request error steps: done, with the status reset, before its upload
    // events - one of which the caller cancels from - and then `error`.
    xhr.readyState = 4;
    xhr.status = 0;
    controller.abort();
    xhr.simulateError();
    const outcome = await promise.then(
      (response) => `resolved ${response.status}`,
      (error: unknown) => `rejected ${(error as Error).name}`,
    );

    expect(outcome).toBe('rejected AbortError');
  });
});

describe('XHRAdapter - a cancel at done from the final upload event of the last download event', () => {
  test('reports no download progress after the cancel', async () => {
    const controller = new AbortController();
    const events: string[] = [];
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      signal: controller.signal,
      onUploadProgress: ({ progress }) => {
        events.push(`upload ${progress}`);
        if (progress === 1) {
          controller.abort();
        }
      },
      onDownloadProgress: ({ progress }) => events.push(`download ${progress}`),
    });
    const xhr = lastXHR;

    // A shim with no state changes, whose last download event comes once it is done.
    xhr.readyState = 4;
    xhr.status = 200;
    xhr.response = new ArrayBuffer(3);
    xhr.simulateDownloadProgress(3, 0);
    xhr.simulateLoad();
    const outcome = await promise.then(
      () => 'resolved',
      (error: unknown) => `rejected ${(error as Error).name}`,
    );

    expect(events).toEqual(['upload 0', 'upload 1']);
    expect(outcome).toBe('rejected AbortError');
  });

  test('a cancel from the final download event at load keeps the answer, as FetchAdapter does', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal: controller.signal,
      onDownloadProgress: ({ progress }) => {
        if (progress === 1) {
          controller.abort();
        }
      },
    });
    const xhr = lastXHR;

    xhr.simulateHeadersReceived(200);
    xhr.readyState = 4;
    xhr.response = new ArrayBuffer(3);
    xhr.simulateLoad();
    const response = await promise;

    expect(response.status).toBe(200);
    expect((response.body as Uint8Array).length).toBe(3);
  });
});

describe('XHRAdapter - a cancel at done carries the answer however it was read', () => {
  test('one load reads first carries its status out', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      signal: controller.signal,
      onUploadProgress: ({ progress }) => {
        if (progress === 1) {
          controller.abort();
        }
      },
    });
    const xhr = lastXHR;

    // An XHR that reports no state at all: `load` is the first to read the answer.
    (xhr as unknown as { readyState: unknown }).readyState = undefined;
    xhr.status = 200;
    xhr.simulateLoad();
    const outcome = (await promise.catch((error: unknown) => error)) as Record<
      PropertyKey,
      unknown
    >;

    expect(outcome.name).toBe('AbortError');
    expect(outcome[STREAM_ABORT_STATUS_KEY]).toBe(200);
  });

  test('a done XHR whose headers cannot be read is not reset by abort()', async () => {
    const controller = new AbortController();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own receiver, and put back after
    const originalSend = FakeXHR.prototype.send;
    // Completes within `send()`, where the caller cancels, with headers that throw.
    FakeXHR.prototype.send = function (this: FakeXHR, body) {
      originalSend.call(this, body);
      this.readyState = 4;
      this.status = 200;
      this.getAllResponseHeaders = () => {
        throw new Error('unreadable');
      };
      controller.abort();
    };

    try {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        signal: controller.signal,
      });

      expect(lastXHR.abortCalled).toBe(false);
      expect(
        ((await promise.catch((error: unknown) => error)) as Error).name,
      ).toBe('AbortError');
    } finally {
      FakeXHR.prototype.send = originalSend;
    }
  });
});

describe("XHRAdapter - the adapter's own abort after a refused body", () => {
  test('is not reported as a cancel when its abort event fires at once', async () => {
    const response = await withPageOrigin('https://api.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
      });
      const xhr = lastXHR;

      xhr.abort = () => {
        xhr.abortCalled = true;
        xhr.simulateAbort();
      };
      xhr.simulateHeadersReceived(
        200,
        'content-encoding: identity\r\ncontent-length: 10\r\n',
      );
      return await promise;
    });

    expect(response.streamErrorCode).toBe('response_too_large');
  });
});

describe('XHRAdapter - a network error once load has started', () => {
  test('leaves load its answer', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      onUploadProgress: ({ progress }) => {
        // A shim that fires its own error from inside the load's final upload event.
        if (progress === 1) {
          lastXHR.simulateError();
        }
      },
    });
    const xhr = lastXHR;

    xhr.readyState = 4;
    xhr.status = 200;
    xhr.response = new ArrayBuffer(2);
    xhr.simulateLoad();
    const response = await promise;

    expect(response.status).toBe(200);
    expect(response.isStreamError).toBeUndefined();
    expect(response.isTransportError).toBeUndefined();
    expect(response.body?.byteLength).toBe(2);
  });
});

describe('XHRAdapter - a runtime timeout once load has started', () => {
  test('leaves load its answer', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'POST',
      headers: {},
      body: 'abc',
      onUploadProgress: ({ progress }) => {
        // A shim that fires its own timeout from inside the load's final upload event.
        if (progress === 1) {
          lastXHR.simulateTimeout();
        }
      },
    });
    const xhr = lastXHR;

    xhr.readyState = 4;
    xhr.status = 200;
    xhr.response = new ArrayBuffer(2);
    xhr.simulateLoad();
    const response = await promise;

    expect(response.status).toBe(200);
  });
});

describe('XHRAdapter - a cancel on an XHR whose abort() fires no abort event', () => {
  test('a cancel once sent settles as the cancel', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });

    // The fake's `abort()` fires nothing, as a shim's that only tears down its transport.
    controller.abort();
    const outcome = (await settlement(promise)) as Record<PropertyKey, unknown>;

    expect(outcome.name).toBe('AbortError');
    expect(outcome[STREAM_ABORT_STATUS_KEY]).toBeUndefined();
    expect(lastXHR.abortCalled).toBe(true);
  });

  test('a cancel once the headers are in settles as the cancel over the answer', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      signal: controller.signal,
    });

    lastXHR.simulateHeadersReceived(200, 'x-kept: yes\r\n');
    controller.abort();
    const outcome = (await settlement(promise)) as Record<PropertyKey, unknown>;

    expect(outcome.name).toBe('AbortError');
    expect(outcome[STREAM_ABORT_STATUS_KEY]).toBe(200);
  });
});

describe('XHRAdapter - a cancel from a callback at a followed redirect', () => {
  test.each([
    ['fires no abort event', false],
    ['fires its abort event at once', true],
  ] as const)(
    'a cancel from the 0-byte download event, on an abort() that %s, ends as the redirect',
    async (_label, isAbortEventFired) => {
      const controller = new AbortController();
      const outcome = await withPageOrigin('https://api.test', async () => {
        const promise = new XHRAdapter().send({
          requestURL: 'https://api.test/start',
          method: 'GET',
          headers: {},
          maxResponseBytes: 4,
          signal: controller.signal,
          onDownloadProgress: ({ progress }) => {
            if (progress === 1) {
              controller.abort();
            }
          },
        });
        const xhr = lastXHR;
        if (isAbortEventFired) {
          xhr.abort = () => {
            xhr.abortCalled = true;
            xhr.simulateAbort();
          };
        }

        // Seen first by the size limit, before the XHR shows any answer.
        xhr.readyState = 1;
        xhr.status = 0;
        xhr.responseURL = 'https://api.test/elsewhere';
        xhr.simulateDownloadProgress(10, 0);
        return await settlement(promise);
      });

      expect(outcome).toBe('resolved');
      expect(controller.signal.aborted).toBe(true);
    },
  );

  test('a cancel from the final upload event on load ends as the redirect, as on the progress path', async () => {
    const controller = new AbortController();
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'POST',
      headers: {},
      body: 'abc',
      signal: controller.signal,
      onUploadProgress: ({ progress }) => {
        if (progress === 1) {
          controller.abort();
        }
      },
    });
    const xhr = lastXHR;

    xhr.readyState = 4;
    xhr.status = 200;
    xhr.responseURL = 'https://api.test/elsewhere';
    xhr.simulateLoad();
    const response = await promise;

    expect(response.wasRedirectDetected).toBe(true);
    expect(response.status).toBe(0);
  });

  test('through the client, a cancel from the download event at a followed redirect ends cancelled', async () => {
    await withPageOrigin('https://api.test', async () => {
      const client = new HTTPClient({
        adapter: new XHRAdapter(),
        baseURL: 'https://api.test',
        maxResponseBytes: 4,
      });
      const builder = client
        .get('/start')
        .onDownloadProgress(({ progress }) => {
          if (progress === 1) {
            builder.cancel();
          }
        });
      const sending = builder.send();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const xhr = lastXHR;
      xhr.abort = () => {
        xhr.abortCalled = true;
        xhr.simulateAbort();
      };

      xhr.readyState = 1;
      xhr.status = 0;
      xhr.responseURL = 'https://api.test/elsewhere';
      xhr.simulateDownloadProgress(10, 0);
      const response = await sending;

      expect(response.isCancelled).toBe(true);
      expect(builder.error?.code).toBe('cancelled');
    });
  });
});

describe('XHRAdapter - a body past the limit before the XHR shows a status', () => {
  test('is judged again once the status is readable, and refused with it', async () => {
    const response = await withPageOrigin('https://api.test', async () => {
      const promise = new XHRAdapter().send({
        requestURL: 'https://api.test/data',
        method: 'GET',
        headers: {},
        maxResponseBytes: 4,
      });
      const xhr = lastXHR;

      // Progress before the XHR shows a status: nothing is decided from it.
      xhr.readyState = 1;
      xhr.status = 0;
      xhr.simulateDownloadProgress(10, 0);
      expect(xhr.abortCalled).toBe(false);

      xhr.simulateHeadersReceived(200, 'x-kept: yes\r\n');
      xhr.simulateDownloadProgress(20, 0);
      return await promise;
    });

    expect(response.status).toBe(200);
    expect(response.streamErrorCode).toBe('response_too_large');
    expect(response.headers['x-kept']).toBe('yes');
  });

  test('a body read as possibly coded at status 0 is judged again once its coding shows', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/data',
      method: 'GET',
      headers: {},
      maxResponseBytes: 4,
    });
    const xhr = lastXHR;

    // No page origin, so a body with no readable coding is possibly coded.
    xhr.readyState = 1;
    xhr.status = 0;
    xhr.simulateDownloadProgress(10, 0);

    xhr.simulateHeadersReceived(200, 'content-encoding: identity\r\n');
    xhr.simulateDownloadProgress(20, 0);
    expect(xhr.abortCalled).toBe(true);
    const response = await promise;

    expect(response.status).toBe(200);
    expect(response.streamErrorCode).toBe('response_too_large');
  });

  test('a followed redirect seen at status 0 with no page origin ends the send at once', async () => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/start',
      method: 'GET',
      headers: {},
      maxResponseBytes: 4,
    });
    const xhr = lastXHR;

    xhr.readyState = 1;
    xhr.status = 0;
    xhr.responseURL = 'https://api.test/elsewhere';
    xhr.simulateDownloadProgress(10, 0);
    const outcome = await settlement(promise);

    expect(outcome).toBe('resolved');
    expect(xhr.abortCalled).toBe(true);
  });
});

test('a redirect an XHR outside a browser reports only at load is the followed redirect, not the page it led to', async () => {
  const promise = new XHRAdapter().send({
    requestURL: 'https://api.test/x',
    method: 'GET',
    headers: {},
    maxResponseBytes: 1000,
  });
  const xhr = lastXHR;

  // The status and headers arrive with no URL to say where they came from.
  xhr.simulateHeadersReceived(200, 'content-type: text/plain\r\n');
  xhr.responseURL = 'https://api.test/y';
  xhr.readyState = 4;
  xhr.response = new TextEncoder().encode('final page').buffer;
  xhr.simulateLoad();
  const response = await promise;

  expect(response.status).toBe(0);
  expect(response.wasRedirectDetected).toBe(true);
  expect(response.detectedRedirectURL).toBe('https://api.test/y');
  expect(response.body).toBeNull();
});

test.each([
  ['shows its URL before the body passes the limit', true],
  ['shows its URL only at load', false],
])(
  'a redirect whose body passes the limit, from an XHR outside a browser that %s',
  async (_kind, isURLShownFirst) => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/x',
      method: 'GET',
      headers: {},
      maxResponseBytes: 10,
    });
    const xhr = lastXHR;

    xhr.simulateHeadersReceived(200, 'content-encoding: identity\r\n');
    if (isURLShownFirst) {
      xhr.responseURL = 'https://api.test/y';
    }

    xhr.simulateDownloadProgress(50, 0);
    const response = await promise;

    // Refused at once either way; reported as the redirect where the URL showed it.
    if (isURLShownFirst) {
      expect(response.status).toBe(0);
      expect(response.wasRedirectDetected).toBe(true);
      expect(response.detectedRedirectURL).toBe('https://api.test/y');
    } else {
      expect(response.streamErrorCode).toBe('response_too_large');
    }
  },
);

test.each([
  ['a 205 past the limit', 205, 50, false],
  ['a 200 whose transfer then fails', 200, 5, true],
])(
  'a redirect an XHR outside a browser shows partway through the download is the redirect: %s',
  async (_kind, status, loaded, doesFailAfter) => {
    const promise = new XHRAdapter().send({
      requestURL: 'https://api.test/x',
      method: 'GET',
      headers: {},
      maxResponseBytes: 10,
    });
    const xhr = lastXHR;

    xhr.simulateHeadersReceived(status);
    xhr.responseURL = 'https://api.test/y';
    xhr.simulateDownloadProgress(loaded, 0);
    if (doesFailAfter) {
      xhr.simulateError();
    }

    const response = await promise;

    expect(response.status).toBe(0);
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://api.test/y');
  },
);

test('headers an XHR outside a browser shows only at load, after a status with none, are the answer', async () => {
  const promise = new XHRAdapter().send({
    requestURL: 'https://api.test/x',
    method: 'GET',
    headers: {},
  });
  const xhr = lastXHR;

  xhr.simulateHeadersReceived(200);
  xhr.getAllResponseHeadersResult = 'content-type: text/plain\r\n';
  xhr.readyState = 4;
  xhr.response = new TextEncoder().encode('hi').buffer;
  xhr.simulateLoad();
  const response = await promise;

  expect(response.status).toBe(200);
  expect(response.headers['content-type']).toBe('text/plain');
});

test('a stop asked for inside send(), where abort() does nothing, is made once send() returns', async () => {
  // An XHR outside a browser that reports a malformed status inside send(), while the
  // response is still loading, and whose abort() does nothing until send() has returned.
  const abortCalls: boolean[] = [];
  // eslint-disable-next-line @typescript-eslint/unbound-method -- put back as it was, below
  const originalSend = FakeXHR.prototype.send;
  FakeXHR.prototype.send = function (this: FakeXHR) {
    let isInsideSend = true;
    this.abort = () => {
      abortCalls.push(isInsideSend);

      if (!isInsideSend) {
        this.readyState = 0;
      }
    };
    this.simulateHeadersReceived(99);
    this.readyState = 3;
    isInsideSend = false;
  };

  try {
    const response = await new XHRAdapter().send({
      requestURL: 'https://api.test/odd',
      method: 'GET',
      headers: {},
    });

    expect(response.status).toBe(0);
    expect(abortCalls).toEqual([true, false]);
  } finally {
    FakeXHR.prototype.send = originalSend;
  }
});

test('a malformed status inside send() with the signal aborted there too stops the XHR once', async () => {
  const controller = new AbortController();
  let abortCalls = 0;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- put back as it was, below
  const originalSend = FakeXHR.prototype.send;
  FakeXHR.prototype.send = function (this: FakeXHR) {
    this.abort = () => {
      abortCalls++;
      this.readyState = 0;
    };
    this.simulateHeadersReceived(99);
    controller.abort();
  };

  try {
    const outcome = await new XHRAdapter()
      .send({
        requestURL: 'https://api.test/odd',
        method: 'GET',
        headers: {},
        signal: controller.signal,
      })
      .then(
        () => 'resolved',
        (error: unknown) => (error as Error).name,
      );

    expect(abortCalls).toBe(1);
    // Answered as the malformed status, read before the cancel.
    expect(outcome).toBe('resolved');
  } finally {
    FakeXHR.prototype.send = originalSend;
  }
});
