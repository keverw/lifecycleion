import { raceSentinel } from '../internal/race-sentinel-test-utils';
import {
  afterEach,
  afterAll,
  beforeAll,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HTTPClient } from './http-client';
import {
  muteConsoleError,
  restoreConsoleError,
} from '../internal/console-test-utils';
import { CookieJar } from './cookie-jar';
import {
  defineHiddenTags,
  markResponseStreamAbort,
} from './internal/adapter-error';
import { startTestServer, type TestServer } from './test-helpers/test-server';
import { derivedRedirectFields, scalarHeader } from './utils';
import { formAsSent } from './internal/form-entries';
import {
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_REQUEST_ATTEMPT_HEADER,
  DEFAULT_REQUEST_ID_HEADER,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  MAX_TIMER_MS,
  NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG,
  NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG,
  REQUEST_BODY_SETTLED_KEY,
  RESPONSE_STREAM_ABORT_FLAG,
  STREAM_FACTORY_CANCEL_KEY,
  STREAM_FACTORY_ERROR_FLAG,
  XHR_BROWSER_TIMEOUT_FLAG,
  EFFECTIVE_REQUEST_HEADERS_KEY,
  STREAM_ABORT_HEADERS_KEY,
  STREAM_ABORT_STATUS_KEY,
} from './consts';
import { MockAdapter, type MockResponse } from './adapters/mock-adapter';
import type {
  AdapterRequest,
  AdapterResponse,
  HTTPAdapter,
  HTTPAdapterResponse,
  HTTPClientConfig,
  HTTPResponse,
  InterceptedRequest,
  RedirectHopInfo,
  RequestInterceptorContext,
  SubClientConfig,
  WritableLike,
} from './types';
import { hostileRejections } from '../internal/hostile-promise-test-utils';

let server: TestServer;
const originalFetch = globalThis.fetch;
const originalAbortSignalAny = Object.getOwnPropertyDescriptor(
  AbortSignal,
  'any',
);
const originalWindow = (globalThis as Record<string, unknown>).window;
const originalDocument = (globalThis as Record<string, unknown>).document;
const originalSelf = (globalThis as Record<string, unknown>).self;
const originalXMLHttpRequest = (globalThis as Record<string, unknown>)
  .XMLHttpRequest;
const originalWorkerGlobalScope = (globalThis as Record<string, unknown>)
  .WorkerGlobalScope;

beforeAll(() => {
  server = startTestServer();
});

afterAll(async () => {
  await server.stop();
});

afterEach(() => {
  // A fake-timer test that timed out never reached its own `finally`.
  jest.useRealTimers();
  if (originalAbortSignalAny !== undefined) {
    Object.defineProperty(AbortSignal, 'any', originalAbortSignalAny);
  }
  globalThis.fetch = originalFetch;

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

  if (originalSelf === undefined) {
    delete (globalThis as Record<string, unknown>).self;
  } else {
    (globalThis as Record<string, unknown>).self = originalSelf;
  }

  if (originalXMLHttpRequest === undefined) {
    delete (globalThis as Record<string, unknown>).XMLHttpRequest;
  } else {
    (globalThis as Record<string, unknown>).XMLHttpRequest =
      originalXMLHttpRequest;
  }

  if (originalWorkerGlobalScope === undefined) {
    delete (globalThis as Record<string, unknown>).WorkerGlobalScope;
  } else {
    (globalThis as Record<string, unknown>).WorkerGlobalScope =
      originalWorkerGlobalScope;
  }
});

function makeClient(overrides = {}) {
  return new HTTPClient({ baseURL: server.url, ...overrides });
}

class InspectableHTTPClient extends HTTPClient {
  public buildSubConfig(overrides: SubClientConfig = {}): HTTPClientConfig {
    return this._buildSubClientConfig(overrides);
  }
}

describe('HTTPClient — basic HTTP methods', () => {
  test('GET returns 200 with JSON body', async () => {
    const client = makeClient({ followRedirects: true });
    const res = await client
      .get('/api/users/1')
      .send<{ id: string; name: string }>();

    expect(res.status).toBe(200);
    expect(res.isJSON).toBe(true);
    expect(res.body.id).toBe('1');
  });

  test('POST sends JSON and returns 201', async () => {
    const client = makeClient({ followRedirects: true });
    const res = await client
      .post('/api/users')
      .json({ name: 'Alice' })
      .send<{ created: boolean }>();
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(true);
  });

  test('PUT echoes body', async () => {
    const client = makeClient({ followRedirects: true });
    const res = await client
      .put('/api/update')
      .json({ value: 42 })
      .send<{ updated: boolean; data: unknown }>();
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(true);
    expect((res.body.data as { value: number }).value).toBe(42);
  });

  test('PATCH echoes body', async () => {
    const client = makeClient({ followRedirects: true });
    const res = await client
      .patch('/api/patch')
      .json({ delta: 1 })
      .send<{ patched: boolean }>();
    expect(res.status).toBe(200);
    expect(res.body.patched).toBe(true);
  });

  test('DELETE returns deleted:true', async () => {
    const client = makeClient();
    const res = await client
      .delete('/api/users/5')
      .send<{ deleted: boolean; id: string }>();
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    expect(res.body.id).toBe('5');
  });

  test('HEAD returns headers, null body', async () => {
    const client = makeClient();
    const res = await client.head('/api/head').send();
    expect(res.status).toBe(200);
    expect(res.headers['x-head-ok']).toBe('true');
  });

  test('absolute https path is sent as-is even when baseURL is set', async () => {
    let capturedURL = '';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest) => {
        capturedURL = request.requestURL;
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({
      baseURL: server.url,
      adapter,
    });

    await client.get('https://other-origin.test/api/z').send();
    expect(capturedURL).toBe('https://other-origin.test/api/z');
  });

  test('rejects cookieJar with browser FetchAdapter at construction time', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    expect(() => new HTTPClient({ cookieJar: new CookieJar() })).toThrow(
      /cookieJar is not supported with FetchAdapter in browser environments/i,
    );
  });

  test('rejects userAgent with browser FetchAdapter at construction time', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    expect(() => new HTTPClient({ userAgent: 'test-agent/1.0' })).toThrow(
      /userAgent is not supported with FetchAdapter in browser environments/i,
    );
  });

  test('allows browser FetchAdapter by default', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    expect(() => new HTTPClient()).not.toThrow();
  });

  test('rejects browser FetchAdapter redirect handling when explicitly enabled', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    expect(() => new HTTPClient({ followRedirects: true })).toThrow(
      /redirect handling is not supported with FetchAdapter in browser environments/i,
    );
  });

  test('allows browser FetchAdapter when followRedirects is false', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    expect(
      () =>
        new HTTPClient({
          followRedirects: false,
        }),
    ).not.toThrow();
  });

  test('rejects non-positive maxRedirects when followRedirects is true', () => {
    expect(() =>
      makeClient({
        followRedirects: true,
        maxRedirects: -1,
      }),
    ).toThrow(
      /maxRedirects must be an integer greater than or equal to 1 when followRedirects is true/i,
    );

    expect(() =>
      makeClient({
        followRedirects: true,
        maxRedirects: 0,
      }),
    ).toThrow(
      /maxRedirects must be an integer greater than or equal to 1 when followRedirects is true/i,
    );
  });

  test('rejects maxRedirects when followRedirects is false', () => {
    expect(() =>
      makeClient({
        followRedirects: false,
        maxRedirects: 1,
      }),
    ).toThrow(/maxRedirects requires followRedirects: true/i);
  });

  test('rejects maxRedirects without followRedirects: true', () => {
    expect(() =>
      makeClient({
        maxRedirects: 3,
      }),
    ).toThrow(/maxRedirects requires followRedirects: true/i);
  });

  test('server-side fetch rejects baseURL without a protocol', () => {
    expect(() => new HTTPClient({ baseURL: 'example.com' })).toThrow(
      /baseURL must be an absolute http\(s\) URL/i,
    );
  });

  test('server-side fetch rejects baseURL with a non-http protocol', () => {
    expect(() => new HTTPClient({ baseURL: 'ftp://example.com' })).toThrow(
      /baseURL must be an absolute http\(s\) URL/i,
    );
  });

  test('server-side fetch allows absolute https baseURL with a path prefix', () => {
    expect(
      () => new HTTPClient({ baseURL: 'https://example.com/api/v1' }),
    ).not.toThrow();
  });

  test('MockAdapter with no baseURL reads an absolute URL as the other adapters do', async () => {
    const response = await new HTTPClient({ adapter: new MockAdapter() })
      .get(' https://other.test/x')
      .send();

    expect(response.requestURL).toBe('https://other.test/x');
  });

  test('MockAdapter rejects relative baseURL prefixes', () => {
    expect(
      () => new HTTPClient({ adapter: new MockAdapter(), baseURL: '/api' }),
    ).toThrow(/baseURL must be an absolute http\(s\) URL/i);
  });

  test.each([
    ' https://api.test',
    '\thttps://api.test',
    'http:a.test',
    'https:/a.test',
    'HTTPS:\\\\a.test',
    '//api.test',
    'ftp://api.test',
    '/api ',
    '/api\t',
  ])(
    'browser fetch holds a baseURL that is no plain path to the absolute spelling: %j',
    (baseURL) => {
      const originalWindow = (globalThis as Record<string, unknown>).window;
      const originalDocument = (globalThis as Record<string, unknown>).document;
      (globalThis as Record<string, unknown>).window = {};
      (globalThis as Record<string, unknown>).document = {};

      try {
        expect(() => new HTTPClient({ baseURL })).toThrow(
          'HTTPClient baseURL must be an absolute http(s) URL',
        );
        expect(
          () => new HTTPClient({ baseURL: 'https://api.test/v1' }),
        ).not.toThrow();
        expect(() => new HTTPClient({ baseURL: 'api' })).not.toThrow();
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
    },
  );

  test('browser fetch allows relative baseURL prefixes', () => {
    const originalWindow = (globalThis as Record<string, unknown>).window;
    const originalDocument = (globalThis as Record<string, unknown>).document;

    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    try {
      expect(() => new HTTPClient({ baseURL: '/api' })).not.toThrow();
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

  test('browser fetch resolves relative baseURL requests against document.baseURI', async () => {
    (globalThis as Record<string, unknown>).window = {
      location: { href: 'https://app.test/shell/index.html' },
    };
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://cdn.test/base/',
    };

    let capturedURL: string | undefined;
    globalThis.fetch = ((
      url: string | URL | Request,
      _init?: RequestInit,
    ): Promise<Response> => {
      capturedURL =
        typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      return Promise.resolve(new Response('ok'));
    }) as unknown as typeof fetch;

    const client = new HTTPClient({ baseURL: '/api' });
    const response = await client.get('/users').send<string>();

    expect(response.status).toBe(200);
    expect(capturedURL).toBe('https://cdn.test/api/users');
  });

  test('a URL naming https without its // is refused before anything is sent, on a page, with MockAdapter, and with a baseURL alike', async () => {
    for (const setup of [
      'page',
      'mock',
      'mock on a page',
      'baseURL',
    ] as const) {
      if (setup === 'page' || setup === 'mock on a page') {
        (globalThis as Record<string, unknown>).window = {
          location: { href: 'https://app.test/dir/page' },
        };
        (globalThis as Record<string, unknown>).document = {
          baseURI: 'https://app.test/dir/page',
        };
      }
      let sends = 0;
      globalThis.fetch = (() => {
        sends++;
        return Promise.resolve(new Response('ok'));
      }) as unknown as typeof fetch;
      const mock = new MockAdapter();
      mock.routes.get('/*', () => {
        sends++;
        return { status: 200 };
      });

      for (const url of [
        'https:/reports/daily',
        'http:reports',
        ' HTTPS:\t/x',
      ]) {
        const builder = new HTTPClient({
          ...(setup.startsWith('mock') ? { adapter: mock } : {}),
          ...(setup === 'baseURL' ? { baseURL: 'https://api.test' } : {}),
        }).get(url);
        await builder.send();

        expect(builder.error?.code).toBe('request_setup_error');
        expect(builder.error?.cause?.message).toContain('without the //');
      }
      expect(sends).toBe(0);
      delete (globalThis as Record<string, unknown>).window;
      delete (globalThis as Record<string, unknown>).document;
    }
  });

  test('an interceptor that rewrites requestURL to https without its // is refused before the adapter runs', async () => {
    const mock = new MockAdapter();
    let runs = 0;
    mock.routes.get('/*', () => {
      runs++;
      return { status: 200 };
    });
    const client = new HTTPClient({ adapter: mock });
    client.addRequestInterceptor((request) => ({
      ...request,
      requestURL: 'https:/reports/daily',
    }));

    const builder = client.get('/start');
    await builder.send();

    // The interceptor's mistake, as any URL it rewrites that cannot be sent.
    expect(runs).toBe(0);
    expect(builder.error?.code).toBe('interceptor_error');
  });

  test('browser fetch resolves protocol-relative paths against the page scheme', async () => {
    (globalThis as Record<string, unknown>).window = {
      location: { href: 'https://app.test/shell/index.html' },
    };
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://app.test/base/',
    };

    let capturedURL: string | undefined;
    globalThis.fetch = ((
      url: string | URL | Request,
      _init?: RequestInit,
    ): Promise<Response> => {
      capturedURL =
        typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      return Promise.resolve(new Response('ok'));
    }) as unknown as typeof fetch;

    const client = new HTTPClient();
    const response = await client
      .get('//cdn.test/assets/app.js')
      .send<string>();

    expect(response.status).toBe(200);
    expect(capturedURL).toBe('https://cdn.test/assets/app.js');
  });

  test('browser FetchAdapter with followRedirects false treats opaque redirects as disabled', async () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    let capturedRedirectMode: RequestInit['redirect'] | undefined;

    globalThis.fetch = ((
      _url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      capturedRedirectMode = init?.redirect;
      return Promise.resolve({
        status: 0,
        type: 'opaqueredirect',
        headers: new Headers(),
      } as Response);
    }) as unknown as typeof fetch;

    const client = new HTTPClient({
      baseURL: 'https://local.test',
      followRedirects: false,
    });
    const builder = client.get('/redirect');
    const response = await builder.send();

    expect(capturedRedirectMode).toBe('manual');
    expect(response.status).toBe(0);
    expect(response.isFailed).toBe(true);
    expect(response.isNetworkError).toBe(false);
    expect(builder.error).not.toBeNull();
    expect(builder.error?.code).toBe('redirect_disabled');
    expect(builder.error?.requestURL).toBe('https://local.test/redirect');
    expect(builder.error?.wasRedirectDetected).toBe(true);
    expect(builder.error?.wasRedirectFollowed).toBe(false);
    expect(builder.error?.redirectHistory).toEqual([]);
  });

  test('browser-restricted header from caller input becomes request_setup_error', async () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    let isFetchCalled = false;
    globalThis.fetch = (() => {
      isFetchCalled = true;
      return Promise.resolve(new Response('ok'));
    }) as unknown as typeof fetch;

    const client = new HTTPClient({ baseURL: 'https://local.test' });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('/users', {
      headers: { host: 'local.test' },
    });
    const res = await builder.send();

    expect(isFetchCalled).toBe(false);
    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('request_setup_error');
    expect(builder.error?.cause?.message).toMatch(
      /header 'host': it is browser-restricted/i,
    );
    expect(errorCodes).toEqual(['request_setup_error']);
  });

  test('a browser-forbidden method is refused before dispatch, not retried', async () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls++;
      return Promise.resolve(new Response('ok'));
    }) as unknown as typeof fetch;

    const client = new HTTPClient({
      baseURL: 'https://local.test',
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
    });
    const builder = client.request('TRACE', '/users');
    const res = await builder.send();

    expect(fetchCalls).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('request_setup_error');
    expect(builder.error?.cause?.message).toMatch(/Fetch Standard forbids/);
  });

  test('browser-restricted header from interceptor becomes interceptor_error', async () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    let isFetchCalled = false;
    globalThis.fetch = (() => {
      isFetchCalled = true;
      return Promise.resolve(new Response('ok'));
    }) as unknown as typeof fetch;

    const client = new HTTPClient({ baseURL: 'https://local.test' });
    const errorCodes: string[] = [];

    client.addRequestInterceptor((request) => ({
      ...request,
      headers: {
        ...request.headers,
        host: 'local.test',
      },
    }));
    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('/users');
    const res = await builder.send();

    expect(isFetchCalled).toBe(false);
    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('interceptor_error');
    expect(builder.error?.cause?.message).toMatch(
      /header 'host': it is browser-restricted/i,
    );
    expect(errorCodes).toEqual(['interceptor_error']);
  });

  test('rejects browser-only unsupported FetchAdapter config in worker-like runtimes', () => {
    class FakeWorkerGlobalScope {}

    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).WorkerGlobalScope =
      FakeWorkerGlobalScope;
    (globalThis as Record<string, unknown>).self = Object.create(
      FakeWorkerGlobalScope.prototype,
    );

    expect(() => new HTTPClient({ cookieJar: new CookieJar() })).toThrow(
      /cookieJar is not supported with FetchAdapter in browser environments/i,
    );
  });

  test('carries `requestBodySettled` through without failing the response', async () => {
    // The upload outcome is advisory: it reaches the caller on an otherwise ordinary
    // success, and touches nothing the client decides. Carried on the response as a
    // transport failure instead, a `413` that stopped reading mid-upload would have
    // arrived as a network error with the server's own explanation dropped.
    const settled = Promise.resolve(new Error('upload cut short'));

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
          requestBodySettled: settled,
        }),
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    })
      .post('/upload')
      .send<{ ok: boolean }>();

    expect(response.status).toBe(200);
    expect(response.isFailed).toBe(false);
    expect(response.isNetworkError).toBe(false);
    expect(response.body).toEqual({ ok: true });
    expect(await response.requestBodySettled).toBeInstanceOf(Error);
  });

  test.each(hostileRejections)(
    'fails, not hangs, on an adapter send rejecting with %s',
    async (_label, make) => {
      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (): Promise<AdapterResponse> =>
          make(new Error('adapter rejected')),
      };

      const outcome = await Promise.race([
        new HTTPClient({ adapter, baseURL: 'http://example.test' })
          .get('/x')
          .send(),
        raceSentinel(200, 'hung'),
      ]);

      expect(outcome).not.toBe('hung');
      expect((outcome as { isFailed: boolean }).isFailed).toBe(true);
    },
  );

  test.each(hostileRejections)(
    'fails, not hangs, on a request interceptor rejecting with %s',
    async (_label, make) => {
      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (): Promise<AdapterResponse> =>
          Promise.resolve({
            status: 200,
            headers: {},
            body: new Uint8Array(),
          }),
      };
      const client = new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
      });
      client.addRequestInterceptor(() =>
        make(new Error('interceptor rejected')),
      );

      const outcome = await Promise.race([
        client.get('/x').send(),
        raceSentinel(200, 'hung'),
      ]);

      expect(outcome).not.toBe('hung');
      expect((outcome as { isFailed: boolean }).isFailed).toBe(true);
    },
  );

  test.each(hostileRejections)(
    'adopts a `requestBodySettled` rejected promise with %s',
    async (_label, make) => {
      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (_request: AdapterRequest): Promise<AdapterResponse> =>
          Promise.resolve({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode('{"ok":true}'),
            requestBodySettled: make(new Error('upload blew up')),
          }),
      };

      const response = await new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
      })
        .post('/upload')
        .send<{ ok: boolean }>();
      const settled = await Promise.race([
        response.requestBodySettled,
        raceSentinel(200, 'hung'),
      ]);

      expect(settled).toBeInstanceOf(Error);
      expect((settled as Error).message).toContain('upload blew up');
    },
  );

  test('adopts a rejecting `requestBodySettled` from an adapter that resolves', async () => {
    // `HTTPAdapter` is a public extension point, and the resolve path handed the adapter's
    // promise straight through with none of the normalization the throw path gets. An
    // adapter answering with a rejecting promise therefore put it on a field documented
    // never to reject: an unhandled rejection for a caller that ignores the field, and a
    // throw for one that awaits it as the docs say to.
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
          requestBodySettled: Promise.reject(new Error('upload blew up')),
        }),
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    })
      .post('/upload')
      .send<{ ok: boolean }>();

    expect(response.status).toBe(200);

    const settled = await response.requestBodySettled;

    expect(settled).toBeInstanceOf(Error);
    expect((settled as Error).message).toContain('upload blew up');
  });

  test('reads a `requestBodySettled` fulfilled with null as a completed upload', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
          // A plain-JS adapter's "no error".
          requestBodySettled: Promise.resolve(null) as unknown as Promise<
            Error | undefined
          >,
        }),
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(response.requestBodySettled).toBeDefined();
    expect(await response.requestBodySettled).toBeUndefined();
  });

  test('a canceled bodied request carries the upload outcome, not a silent success', async () => {
    // The hole this closes: a cancel settles with no adapter response, so the field was
    // omitted - and `await undefined` is `undefined`, which is the documented value for an
    // upload that went out *in full*. A caller following the docs concluded its upload
    // completed for a body that was cut off mid-flight, on the one path where it would
    // think to ask. The adapter tags the throw instead; the client reads it off there.
    const uploadFailure = new Error('upload cut short');
    const controller = new AbortController();

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        // Aborted from inside the adapter: aborting first returns before `send` is ever
        // called, which is not the shape this is about.
        controller.abort();

        const abortErr = new Error('Request aborted');

        abortErr.name = 'AbortError';
        Object.assign(abortErr, {
          [REQUEST_BODY_SETTLED_KEY]: Promise.resolve(uploadFailure),
        });

        return Promise.reject(abortErr);
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    })
      .post('/upload')
      .json({ a: 1 })
      .signal(controller.signal)
      .send();

    expect(response.isCanceled).toBe(true);
    expect(response.status).toBe(0);

    // Presence first: the documented contract is that a bodied request has the field, and
    // an absent one answers `undefined` through `await` without ever being missing.
    expect(response.requestBodySettled).toBeDefined();
    expect((await response.requestBodySettled)?.cause).toBe(uploadFailure);
  });

  test('a followed redirect keeps the upload outcome from the hop that had the body', async () => {
    // A followed `302` rewrites a `POST` to a bodiless `GET`, and the outcome was
    // recomputed per hop off the final hop's own response - which has no writer and
    // nothing to report. `await response.requestBodySettled` then answered `undefined`,
    // the documented "the body went out" value, for exactly the early-ack
    // `POST` -> `302` -> `GET` shape the field exists to expose.
    const uploadFailure = new Error('server answered before the body finished');
    const sent: Array<{ method: string; hasBody: boolean }> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sent.push({
          method: request.method,
          hasBody: request.body !== undefined && request.body !== null,
        });

        if (sent.length === 1) {
          return Promise.resolve({
            status: 302,
            headers: { location: '/done' },
            body: null,
            requestBodySettled: Promise.resolve(uploadFailure),
          });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    })
      .post('/upload')
      .json({ a: 1 })
      .send<{ ok: boolean }>();

    expect(sent).toEqual([
      { method: 'POST', hasBody: true },
      { method: 'GET', hasBody: false },
    ]);
    expect(response.status).toBe(200);
    expect(response.wasRedirectFollowed).toBe(true);
    expect(response.requestBodySettled).toBeDefined();
    expect((await response.requestBodySettled)?.cause).toBe(uploadFailure);
  });

  test('a terminal 3xx with no Location after a bodied hop still carries the upload outcome', async () => {
    // The one terminal redirect branch that built from the hop's own response and passed
    // nothing explicit. After `POST` -> `302` -> `GET` -> `302` with no `Location`, the
    // last hop is bodiless, so the response had nothing to adopt and `await
    // response.requestBodySettled` answered `undefined` for the upload hop one cut short.
    const uploadFailure = new Error('cut short on hop one');
    let hop = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;

        if (hop === 1) {
          return Promise.resolve({
            status: 302,
            headers: { location: '/next' },
            body: null,
            requestBodySettled: Promise.resolve(uploadFailure),
          });
        }

        return Promise.resolve({
          status: 302,
          headers: {},
          body: null,
        });
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(hop).toBe(2);
    expect(response.status).toBe(302);
    expect(response.wasRedirectFollowed).toBe(true);
    expect(response.requestBodySettled).toBeDefined();
    expect((await response.requestBodySettled)?.cause).toBe(uploadFailure);
  });

  test('a throw between hops still carries the upload outcome', async () => {
    // The `catch` around the whole of `send()` was the one terminal path that built with
    // nothing. A cookie jar that throws while the redirect request is being prepared
    // lands there after a hop that had a body, and the response it built answered
    // `undefined` - the documented success value - for an upload that was cut short.
    const uploadFailure = new Error('cut short');

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          headers: { location: '/next' },
          body: null,
          requestBodySettled: Promise.resolve(uploadFailure),
        }),
    };

    const jar = new CookieJar();

    jar.getCookieHeaderString = (url: string): string => {
      if (url.includes('/next')) {
        throw new Error('jar refused');
      }

      return '';
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
      cookieJar: jar,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(response.isFailed).toBe(true);
    expect(response.status).toBe(0);
    expect((await response.requestBodySettled)?.cause).toBe(uploadFailure);
  });

  test('a jar that throws between hops reports the interceptor-rewritten initial URL and the target', async () => {
    // A throw between hops once reached the `catch` around the whole of `send()`, which
    // built its response from the request as it was before the initial-phase interceptors
    // ran, so `initialURL` named a URL that was never sent. The jar failure is now caught
    // where the redirect is prepared, and reports the target it was preparing.
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          headers: { location: '/next' },
          body: null,
        }),
    };

    const jar = new CookieJar();

    jar.getCookieHeaderString = (url: string): string => {
      if (url.includes('/next')) {
        throw new Error('jar refused');
      }

      return '';
    };

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
      cookieJar: jar,
    });
    client.addRequestInterceptor((request) => ({
      ...request,
      requestURL: 'http://example.test/rewritten',
    }));

    const observedURLs: string[] = [];
    client.addErrorObserver((_error, request) => {
      observedURLs.push(request.requestURL);
    });

    const builder = client.get('/original');
    const response = await builder.send();

    expect(builder.error?.code).toBe('request_setup_error');
    expect(response.initialURL).toBe('http://example.test/rewritten');
    // The redirect target it failed preparing, as the docs have `requestURL`.
    expect(response.requestURL).toBe('http://example.test/next');
    expect(observedURLs).toEqual(['http://example.test/next']);
  });

  test('a throw between later hops reports the redirect it was preparing, after the hop already followed', async () => {
    // A throw while preparing the second redirect - after one had already been followed -
    // once read as a failure of the first request: initial URL as `requestURL`, empty
    // redirect history. It reports the second redirect's target, with the first hop kept
    // in the history.
    let hop = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        hop++;

        return Promise.resolve({
          status: 302,
          headers: { location: hop === 1 ? '/next' : '/third' },
          body: null,
        });
      },
    };

    const jar = new CookieJar();

    jar.getCookieHeaderString = (url: string): string => {
      if (url.includes('/third')) {
        throw new Error('jar refused');
      }

      return '';
    };

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
      cookieJar: jar,
    });

    const observedURLs: string[] = [];
    client.addErrorObserver((_error, request) => {
      observedURLs.push(request.requestURL);
    });

    const builder = client.get('/first');
    const response = await builder.send();

    expect(hop).toBe(2);
    expect(builder.error?.code).toBe('request_setup_error');
    expect(response.initialURL).toBe('http://example.test/first');
    // The redirect target it failed preparing, after the hop already followed.
    expect(response.requestURL).toBe('http://example.test/third');
    expect(response.redirectHistory).toEqual([
      'http://example.test/next',
      'http://example.test/third',
    ]);
    expect(observedURLs).toEqual(['http://example.test/third']);
  });

  test("a followed redirect waits for the hop's upload to settle first", async () => {
    // `NodeAdapter.send()` resolves when the response is consumed, so an early `3xx`
    // arrives with the writer still running - and the next hop went out beside it. A
    // `307` then uploaded the same body twice at once. The hop's upload settles first.
    let settledAt = 0;
    let secondHopStartedAt = 0;
    let hop = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;

        if (hop === 1) {
          return Promise.resolve({
            status: 307,
            headers: { location: '/again' },
            body: null,
            requestBodySettled: new Promise((resolve) => {
              setTimeout(() => {
                settledAt = Date.now();
                resolve(undefined);
              }, 60);
            }),
          });
        }

        secondHopStartedAt = Date.now();

        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(response.status).toBe(200);
    expect(hop).toBe(2);
    expect(settledAt).toBeGreaterThan(0);
    expect(secondHopStartedAt).toBeGreaterThanOrEqual(settledAt);
  });

  test("a 307 that resends an empty form waits for the hop's upload to settle first", async () => {
    // An empty form still goes out as a body: its closing boundary.
    let isSettled = false;
    let isSettledAtSecondHop: boolean | undefined;
    let hop = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        hop++;

        if (hop === 1) {
          return Promise.resolve({
            status: 307,
            headers: { location: '/again' },
            body: null,
            requestBodySettled: new Promise((resolve) => {
              setTimeout(() => {
                isSettled = true;
                resolve(undefined);
              }, 20);
            }),
          });
        }

        isSettledAtSecondHop = isSettled;
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    })
      .post('/upload')
      .formData(new FormData())
      .send();

    expect(response.status).toBe(200);
    expect(hop).toBe(2);
    expect(isSettledAtSecondHop).toBe(true);
  });

  test.each([303, 302, 301])(
    "a %d that drops a POST's body follows without waiting for the hop's upload",
    async (status) => {
      // The next hop sends no body, so it puts nothing on the wire beside the upload, and
      // the upload the server answered is torn down as the redirect is followed.
      let hop = 0;
      const signals: AbortSignal[] = [];
      const nextHop: AdapterRequest[] = [];
      // A timer queued as the first hop answers: the next hop goes out before it runs,
      // so the client waited on no timer.
      let hasTimerRun = false;
      let hasTimerRunBeforeNextHop: boolean | undefined;

      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (request: AdapterRequest): Promise<AdapterResponse> => {
          hop++;
          signals.push(request.signal as AbortSignal);

          if (hop === 1) {
            setTimeout(() => {
              hasTimerRun = true;
            }, 0);

            return Promise.resolve({
              status,
              headers: { location: '/next' },
              body: null,
              // Settles only once the attempt is torn down: waiting on it would end
              // the request at the timeout.
              requestBodySettled: new Promise((resolve) => {
                request.signal?.addEventListener('abort', () =>
                  resolve(
                    Object.assign(new Error('Request aborted'), {
                      name: 'AbortError',
                    }),
                  ),
                );
              }),
            });
          }

          nextHop.push(request);
          hasTimerRunBeforeNextHop = hasTimerRun;

          return Promise.resolve({ status: 200, headers: {}, body: null });
        },
      };

      const response = await new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
        followRedirects: true,
        timeout: 1000,
      })
        .post('/upload')
        .json({ a: 1 })
        .send();

      expect(response.status).toBe(200);
      expect(response.isTimeout).toBe(false);
      expect(hop).toBe(2);
      expect(hasTimerRunBeforeNextHop).toBe(false);
      expect(nextHop[0].method).toBe('GET');
      expect(nextHop[0].body ?? null).toBeNull();
      expect(signals[0].aborted).toBe(true);
      // The bodied hop's outcome, carried onto the final response, naming the redirect
      // that ended it.
      const outcome = await response.requestBodySettled;
      expect(outcome?.message).toBe(
        'Request body upload ended: a redirect was followed',
      );
      expect((outcome?.cause as Error).message).toBe('Request aborted');
    },
  );

  test('an upload a redirect tears down whose adapter ignores the abort reports its fate unknown', async () => {
    // The first hop's outcome never settles, abort or not: the final response's outcome
    // still settles, after the abort grace, rather than waiting for good.
    let hop = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        hop++;
        const answer: AdapterResponse =
          hop === 1
            ? {
                status: 303,
                headers: { location: '/next' },
                body: null,
                requestBodySettled: new Promise<Error | undefined>(() => {}),
              }
            : { status: 200, headers: {}, body: null };

        return Promise.resolve(answer);
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
      timeout: 0,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(response.status).toBe(200);
    expect(hop).toBe(2);
    const outcome = await Promise.race([
      response.requestBodySettled,
      new Promise((resolve) => setTimeout(() => resolve('pending'), 3000)),
    ]);
    expect((outcome as Error).message).toBe(
      "The request body's upload outcome is unknown: the adapter did not settle after the attempt was aborted, and the client gave up on it",
    );
  });

  describe('an upload a cancel gives up on whose adapter ignores the abort reports its fate unknown', () => {
    const UNKNOWN =
      "The request body's upload outcome is unknown: the adapter did not settle after the attempt was aborted, and the client gave up on it";
    // The first answer's outcome never settles, abort or not.
    const ignoringAdapter = (firstStatus: number) => {
      const signals: AbortSignal[] = [];
      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (request: AdapterRequest): Promise<AdapterResponse> => {
          signals.push(request.signal as AbortSignal);
          const answer: AdapterResponse =
            signals.length === 1
              ? {
                  status: firstStatus,
                  headers: { location: '/next' },
                  body: null,
                  requestBodySettled: new Promise<Error | undefined>(() => {}),
                }
              : { status: 200, headers: {}, body: null };

          return Promise.resolve(answer);
        },
      };

      return { adapter, signals };
    };
    const outcomeWithin = (outcome: Promise<Error | undefined> | undefined) =>
      Promise.race([
        outcome,
        new Promise((resolve) => setTimeout(() => resolve('pending'), 3000)),
      ]);

    test('canceled during the wait before a 307 hop', async () => {
      const { adapter, signals } = ignoringAdapter(307);
      const builder = new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
        followRedirects: true,
        timeout: 0,
      })
        .post('/upload')
        .json({ a: 1 });
      setTimeout(() => builder.cancel('stop'), 20);
      const response = await builder.send();

      expect(response.isCanceled).toBe(true);
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(true);
      expect(
        ((await outcomeWithin(response.requestBodySettled)) as Error).message,
      ).toBe(UNKNOWN);
    });

    test('canceled during the wait before a retry', async () => {
      const { adapter, signals } = ignoringAdapter(503);
      const builder = new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
        timeout: 0,
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      })
        .put('/upload')
        .json({ a: 1 });
      setTimeout(() => builder.cancel('stop'), 20);
      const response = await builder.send();

      expect(response.isCanceled).toBe(true);
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(true);
      expect(
        ((await outcomeWithin(response.requestBodySettled)) as Error).message,
      ).toBe(UNKNOWN);
    });
  });

  test('an upload a redirect tears down that ends in a failure of its own keeps it', async () => {
    // The upload ends in a reset rather than the teardown's abort - a reset that won the
    // race with it - so the failure is the upload's own and is reported as it is.
    let hop = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;
        const answer: AdapterResponse =
          hop === 1
            ? {
                status: 303,
                headers: { location: '/next' },
                body: null,
                requestBodySettled: new Promise((resolve) => {
                  request.signal?.addEventListener('abort', () =>
                    resolve(
                      Object.assign(new Error('socket hang up'), {
                        code: 'ECONNRESET',
                      }),
                    ),
                  );
                }),
              }
            : { status: 200, headers: {}, body: null };
        return Promise.resolve(answer);
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    const outcome = await response.requestBodySettled;
    expect(response.status).toBe(200);
    expect(outcome?.message).toBe('socket hang up');
  });

  test('a 303 never tears down an upload whose outcome has already settled', async () => {
    // The hop's upload settles a varying number of microtask hops after the answer, so
    // some runs reach the teardown before it and some after. Whenever the attempt is
    // torn down, the outcome it reported must still be pending: an upload whose outcome
    // has settled is known to be over.
    let aborts = 0;
    for (let hops = 0; hops <= 12; hops++) {
      let hop = 0;
      let observed: Promise<Error | undefined> | undefined;
      let wasSettledAtAbort: boolean | undefined;
      let didAbort = false;
      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (request: AdapterRequest): Promise<AdapterResponse> => {
          hop++;
          if (hop > 1) {
            return Promise.resolve({ status: 200, headers: {}, body: null });
          }
          request.signal?.addEventListener('abort', () => {
            didAbort = true;
            wasSettledAtAbort =
              observed !== undefined && Bun.peek(observed) !== observed;
          });
          let settled: Promise<undefined> = Promise.resolve(undefined);
          for (let i = 0; i < hops; i++) {
            settled = settled.then(() => undefined);
          }
          return Promise.resolve({
            status: 303,
            headers: { location: '/next' },
            body: null,
            requestBodySettled: settled,
          });
        },
      };
      const client = new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
        followRedirects: true,
      });
      client.addResponseObserver(
        (response) => {
          observed = response.requestBodySettled;
        },
        { phases: ['redirect'] },
      );

      const response = await client.post('/upload').json({ a: 1 }).send();

      expect(response.status).toBe(200);
      expect(observed).toBeDefined();
      expect(wasSettledAtAbort ?? false).toBe(false);
      aborts += didAbort ? 1 : 0;
    }
    // Some runs reached the teardown first, so the check was put to the test.
    expect(aborts).toBeGreaterThan(0);
    expect(aborts).toBeLessThan(13);
  });

  test("a 303 after the hop's upload settled leaves that attempt's signal alone", async () => {
    // The server read the whole body and then answered: there is no upload to tear down.
    let hop = 0;
    const signals: AbortSignal[] = [];
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;
        signals.push(request.signal as AbortSignal);

        const answer: AdapterResponse =
          hop === 1
            ? {
                status: 303,
                headers: { location: '/next' },
                body: null,
                requestBodySettled: Promise.resolve(undefined),
              }
            : { status: 200, headers: {}, body: null };
        return Promise.resolve(answer);
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(response.status).toBe(200);
    expect(hop).toBe(2);
    expect(signals[0].aborted).toBe(false);
    expect(await response.requestBodySettled).toBeUndefined();
  });

  test('a cancel during that wait is not held for the upload', async () => {
    const controller = new AbortController();
    let hop = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;

        return Promise.resolve({
          status: 307,
          headers: { location: '/again' },
          body: null,
          // Never settles on its own: the wait must end with the cancel.
          requestBodySettled: new Promise(() => {}),
        });
      },
    };

    const pending = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    })
      .post('/upload')
      .json({ a: 1 })
      .signal(controller.signal)
      .send();

    setTimeout(() => controller.abort('gave up waiting'), 30);

    const startedAt = Date.now();
    const response = await pending;

    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(response.isCanceled).toBe(true);
    expect(hop).toBe(1);
    // Carried off the hop the cancel interrupted: the upload was still going out, and
    // `undefined` here would read as "the body went out in full".
    expect(response.requestBodySettled).toBeDefined();
  });

  test("a cancel during that wait keeps the caller's abort reason", async () => {
    // Every other abort path reads the signal's reason onto the error; this one built
    // the canceled response and broke to the failure block with the reason unset.
    const controller = new AbortController();

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 307,
          headers: { location: '/again' },
          body: null,
          requestBodySettled: new Promise(() => {}),
        }),
    };

    const builder = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    })
      .post('/upload')
      .json({ a: 1 })
      .signal(controller.signal);

    const pending = builder.send();

    setTimeout(() => controller.abort('gave up waiting'), 30);

    const response = await pending;

    expect(response.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('gave up waiting');
  });

  test('a function carrying getType() and send() is accepted as an adapter', async () => {
    const adapter = Object.assign(() => {}, {
      getType: () => 'fetch' as const,
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({ status: 200, headers: {}, body: null }),
    }) satisfies HTTPAdapter;

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    })
      .get('/')
      .send();

    expect(response.status).toBe(200);
  });

  test('the getType of an adapter is read once and called on the adapter, and a sub-client sharing it reads it not at all', async () => {
    let getTypeReads = 0;
    const receivers: unknown[] = [];
    const adapter = {
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({ status: 200, headers: {}, body: null }),
    } as unknown as HTTPAdapter;
    Object.defineProperty(adapter, 'getType', {
      get() {
        if (++getTypeReads > 1) {
          throw new Error('getType read again');
        }

        return function (this: unknown) {
          receivers.push(this);
          return 'fetch';
        };
      },
    });

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    });
    const subClient = client.createSubClient();

    expect((await client.get('/').send()).status).toBe(200);
    expect((await subClient.get('/').send()).status).toBe(200);
    expect(subClient.adapterType).toBe('fetch');
    expect(getTypeReads).toBe(1);
    expect(receivers).toHaveLength(1);
    expect(receivers[0]).toBe(adapter);
  });

  test('the send of an adapter is not read when the client is built, but once as each attempt goes out, and that read is the one called', async () => {
    let sendReads = 0;
    const adapter = { getType: () => 'fetch' } as unknown as HTTPAdapter;
    // Hands out one handler, on its first read only.
    Object.defineProperty(adapter, 'send', {
      get() {
        if (++sendReads > 1) {
          return undefined;
        }

        return (): Promise<AdapterResponse> =>
          Promise.resolve({ status: 200, headers: {}, body: null });
      },
    });

    const client = new HTTPClient({ adapter, baseURL: 'http://example.test' });

    expect(sendReads).toBe(0);
    expect((await client.get('/').send()).status).toBe(200);
    expect(sendReads).toBe(1);
  });

  test('an adapter without a send is built, and fails a request once, as a configuration adapter_error saying so', async () => {
    let sendReads = 0;
    const adapter = { getType: () => 'fetch' } as unknown as HTTPAdapter;
    Object.defineProperty(adapter, 'send', {
      get() {
        sendReads++;
        return undefined;
      },
    });
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 3, delayMS: 0 },
    });
    const builder = client.get('/');
    const response = await builder.send();

    expect(sendReads).toBe(1);
    expect(builder.attemptCount).toBe(1);
    expect(response.isFailed).toBe(true);
    expect(response.isNetworkError).toBe(false);
    expect(builder.error?.code).toBe('adapter_error');
    expect(String(builder.error?.cause)).toContain(
      'HTTPClient adapter send must be a function (got undefined)',
    );
  });

  test('an adapter send whose read throws fails the request once, as a configuration adapter_error', async () => {
    let sendReads = 0;
    const adapter = { getType: () => 'fetch' } as unknown as HTTPAdapter;
    Object.defineProperty(adapter, 'send', {
      get() {
        sendReads++;
        throw new Error('no send');
      },
    });
    const builder = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 3, delayMS: 0 },
    }).get('/');
    const response = await builder.send();

    expect(sendReads).toBe(1);
    expect(response.isNetworkError).toBe(false);
    expect(builder.error?.code).toBe('adapter_error');
    expect(String(builder.error?.cause)).toContain('no send');
  });

  test('a redirect hop whose adapter send is gone is not followed: nothing was sent to its target', async () => {
    let sendReads = 0;
    const adapter = { getType: () => 'node' } as unknown as HTTPAdapter;
    // A working send for the first hop only.
    Object.defineProperty(adapter, 'send', {
      get() {
        if (++sendReads > 1) {
          return undefined;
        }

        return (): Promise<AdapterResponse> =>
          Promise.resolve({
            status: 302,
            headers: { location: 'http://example.test/next' },
            body: null,
          });
      },
    });
    const builder = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    }).get('/start');
    const response = await builder.send();

    expect(sendReads).toBe(2);
    expect(builder.error?.code).toBe('adapter_error');
    expect(response.isNetworkError).toBe(false);
    expect(response.wasRedirectFollowed).toBe(false);
    expect(response.detectedRedirectURL).toBe('http://example.test/next');
  });

  test('an adapter whose requestBodySettled never settles fails the redirect as a timeout at the request timeout', async () => {
    // `NodeAdapter` bounds its own promise through the upload stall watchdog. A custom
    // adapter is a public extension point, and one that set the field and never settled
    // it held a followed `307`/`308` until the caller aborted - no timeout, no error,
    // nothing on any channel. Bounded now by the caller's own `timeout`, and what
    // happens at the bound is a failed request, not a second hop: dispatching the body
    // again beside an upload nobody can say has finished is the double-send the wait
    // exists to prevent.
    let hop = 0;

    const signals: AbortSignal[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'fetch',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;

        if (request.signal) {
          signals.push(request.signal);
        }

        return Promise.resolve({
          status: 307,
          headers: { location: '/again' },
          body: null,
          requestBodySettled: new Promise(() => {}),
        });
      },
    };

    const reports: ErrorEvent[] = [];
    const onGlobalError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onGlobalError);

    try {
      const startedAt = Date.now();
      const response = await new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
        followRedirects: true,
        timeout: 100,
      })
        .post('/upload')
        .json({ a: 1 })
        .send();

      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(hop).toBe(1);
      expect(response.isTimeout).toBe(true);
      expect(response.isCanceled).toBe(false);
      // Still carried, and it settles: the adapter ignored the abort past its grace, so
      // the upload's fate is unknown.
      expect((await response.requestBodySettled)?.message).toBe(
        "The request body's upload outcome is unknown: the adapter did not settle after the attempt was aborted, and the client gave up on it",
      );
      // And the hop given up on is torn down, as a per-attempt timeout tears one down:
      // the request has been reported as timed out, so its upload must not go on
      // putting bytes on the wire. `NodeAdapter` answers this signal by destroying the
      // request; a custom adapter is expected to.
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);

      // The timeout error cannot say why; this does, and names the adapter.
      expect(reports).toHaveLength(1);
      expect((reports[0]?.error as Error).message).toContain(
        "'fetch' adapter's requestBodySettled does not settle",
      );
      expect((reports[0]?.error as Error).message).toContain('redirect');
    } finally {
      globalThis.removeEventListener('error', onGlobalError);
    }
  });

  test('an adapter whose requestBodySettled never settles fails the retry as a timeout at the request timeout', async () => {
    // The retry path waits the same way, after the backoff, and is bounded the same
    // way: a `503` answered mid-upload must not have its next attempt dispatched beside
    // the first attempt's body.
    let attempts = 0;
    const signals: AbortSignal[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'fetch',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        attempts++;

        if (request.signal) {
          signals.push(request.signal);
        }

        return Promise.resolve({
          status: 503,
          headers: {},
          body: null,
          requestBodySettled: new Promise(() => {}),
        });
      },
    };

    const reports: ErrorEvent[] = [];
    const onGlobalError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onGlobalError);

    try {
      const response = await new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
        timeout: 100,
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
      })
        .put('/upload')
        .json({ a: 1 })
        .send();

      expect(attempts).toBe(1);
      expect(response.isTimeout).toBe(true);
      expect((await response.requestBodySettled)?.message).toBe(
        "The request body's upload outcome is unknown: the adapter did not settle after the attempt was aborted, and the client gave up on it",
      );
      expect(reports).toHaveLength(1);
      expect((reports[0]?.error as Error).message).toContain('retry');
      // The attempt given up on is torn down with the request; see the redirect test.
      expect(signals[0]?.aborted).toBe(true);
    } finally {
      globalThis.removeEventListener('error', onGlobalError);
    }
  });

  test('silence before the wait began counts toward the stall bound', async () => {
    // The stall clock is read on entry: a hop that answers 1900ms after dispatch and
    // never reports progress has 1900ms of silence already, and the wait under a 2000ms
    // bound expires about 100ms later, not 2000ms. The silence is put on the monotonic
    // clock the wait reads rather than slept through: the adapter moves
    // `performance.now()` 1900ms ahead before it answers.
    const readClock = performance.now.bind(performance);
    let silenceMS = 0;
    const clock = spyOn(performance, 'now').mockImplementation(
      () => readClock() + silenceMS,
    );
    let hop = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'fetch',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;
        silenceMS = 1900;

        return Promise.resolve({
          status: 307,
          headers: { location: '/again' },
          body: null,
          requestBodySettled: new Promise(() => {}),
        });
      },
    };

    const onGlobalError = (event: Event): void => {
      event.preventDefault();
    };

    globalThis.addEventListener('error', onGlobalError);

    try {
      // A wait given a fresh bound on entry would answer 2000ms in, after this timer: it
      // is set before the request, and timers run in the order they come due, so a
      // runner whose timers fire late cannot reorder them.
      const freshBound = raceSentinel(2000, 'fresh bound');
      const startedAt = Date.now();
      const response = await Promise.race([
        new HTTPClient({
          adapter,
          baseURL: 'http://example.test',
          followRedirects: true,
          timeout: 2000,
        })
          .post('/upload')
          .json({ a: 1 })
          .send(),
        freshBound,
      ]);

      expect(response).not.toBe('fresh bound');
      expect(hop).toBe(1);
      expect(response !== 'fresh bound' && response.isTimeout).toBe(true);
      // The rest of the bound is still waited out, not skipped.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(90);
    } finally {
      clock.mockRestore();
      globalThis.removeEventListener('error', onGlobalError);
    }
  });

  test('an upload still reporting progress past the request timeout is not cut', async () => {
    // A stall bound, not a deadline. The adapter here keeps reporting progress every
    // 30ms for 600ms after answering the `307`, against a `timeout` of 400ms, and only
    // then settles: the wait must follow it to the end and dispatch the second hop, not
    // fail at 400ms with the body still moving. The gap between reports is far inside
    // the bound, so a slow runner's late timers do not read as a stall.
    let hop = 0;
    let settleFirst!: () => void;

    const adapter: HTTPAdapter = {
      getType: () => 'fetch',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;

        if (hop === 2) {
          return Promise.resolve({ status: 200, headers: {}, body: null });
        }

        const settled = new Promise<Error | undefined>((resolve) => {
          settleFirst = () => resolve(undefined);
        });

        let ticks = 0;
        const ticker = setInterval(() => {
          ticks++;
          request.onUploadProgress?.({
            loaded: ticks,
            total: 10,
            progress: ticks / 10,
          });

          if (ticks >= 20) {
            clearInterval(ticker);
            settleFirst();
          }
        }, 30);

        return Promise.resolve({
          status: 307,
          headers: { location: '/again' },
          body: null,
          requestBodySettled: settled,
        });
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
      timeout: 400,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(hop).toBe(2);
    expect(response.status).toBe(200);
    expect(response.isTimeout).toBe(false);
  });

  test('a timeout of 0 leaves the wait unbounded, as it leaves the per-attempt timer', async () => {
    const controller = new AbortController();
    let hop = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'fetch',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;

        return Promise.resolve({
          status: 307,
          headers: { location: '/again' },
          body: null,
          requestBodySettled: new Promise(() => {}),
        });
      },
    };

    const pending = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
      timeout: 0,
    })
      .post('/upload')
      .json({ a: 1 })
      .signal(controller.signal)
      .send();

    const stillWaiting = Symbol('still waiting');
    const outcome = await Promise.race([
      pending,
      new Promise<typeof stillWaiting>((resolve) => {
        setTimeout(() => resolve(stillWaiting), 150);
      }),
    ]);

    expect(outcome).toBe(stillWaiting);
    expect(hop).toBe(1);

    controller.abort('gave up');

    const response = await pending;

    expect(response.isCanceled).toBe(true);
    expect(response.isTimeout).toBe(false);
  });

  test('a 307 that resends the body reports the resent upload, not the first', async () => {
    // The latest hop that had a body is the answer: a `307` puts the body on the wire
    // again, and its outcome is the one behind the final response.
    const firstFailure = new Error('first hop cut short');
    let hop = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;

        if (hop === 1) {
          return Promise.resolve({
            status: 307,
            headers: { location: '/again' },
            body: null,
            requestBodySettled: Promise.resolve(firstFailure),
          });
        }

        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
          requestBodySettled: Promise.resolve(undefined),
        });
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(hop).toBe(2);
    expect(response.requestBodySettled).toBeDefined();
    expect(await response.requestBodySettled).toBeUndefined();
  });

  test('a redirect loop after a bodied hop still carries the upload outcome', async () => {
    const uploadFailure = new Error('cut short');

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 307,
          headers: { location: '/loop' },
          body: null,
          requestBodySettled: Promise.resolve(uploadFailure),
        }),
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: true,
      maxRedirects: 2,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(response.isFailed).toBe(true);
    expect((await response.requestBodySettled)?.cause).toBe(uploadFailure);
  });

  test('a timed-out bodied request carries the upload outcome', async () => {
    const uploadFailure = new Error('upload never finished');

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => {
            const abortErr = new Error('Request aborted');

            abortErr.name = 'AbortError';
            Object.assign(abortErr, {
              [REQUEST_BODY_SETTLED_KEY]: Promise.resolve(uploadFailure),
            });

            reject(abortErr);
          });
        }),
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      timeout: 20,
    })
      .post('/upload')
      .json({ a: 1 })
      .send();

    expect(response.isTimeout).toBe(true);
    expect(response.requestBodySettled).toBeDefined();
    expect((await response.requestBodySettled)?.cause).toBe(uploadFailure);
  });

  test('a requestBodySettled whose thenable check throws does not fail the response', async () => {
    // Deciding whether the field is a thenable reads `.then` on a value the adapter made.
    // A `Proxy` that throws on that read threw out of `_buildResponse`, after the request
    // had already succeeded - a `200` turned into a synthetic failed status-0 response
    // over a field documented as advisory. Unusable is treated as absent.
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error('no then for you');
        },
      },
    );

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
          requestBodySettled: hostile as unknown as Promise<Error | undefined>,
        }),
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    })
      .post('/upload')
      .json({ a: 1 })
      .send<{ ok: boolean }>();

    expect(response.status).toBe(200);
    expect(response.isFailed).toBe(false);
    expect(response.body).toEqual({ ok: true });
    expect(response.requestBodySettled).toBeUndefined();
  });

  test('a tagged value whose thenable check throws is ignored on the throw path too', async () => {
    // The same read on the tag an adapter puts on the error it throws.
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error('no then for you');
        },
      },
    );
    const controller = new AbortController();

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        controller.abort();

        const abortErr = new Error('Request aborted');

        abortErr.name = 'AbortError';
        Object.assign(abortErr, { [REQUEST_BODY_SETTLED_KEY]: hostile });

        return Promise.reject(abortErr);
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    })
      .post('/upload')
      .json({ a: 1 })
      .signal(controller.signal)
      .send();

    expect(response.isCanceled).toBe(true);
    expect(response.requestBodySettled).toBeUndefined();
  });

  test('a tagged value that is not a promise is ignored rather than awaited', async () => {
    // The tag is an ordinary property on an object this client did not create. `await` on
    // a non-thenable resolves to the value itself, so trusting it would report the tag as
    // the upload's own outcome - a string, or anything else a caller's `Error` subclass
    // happens to carry under that name.
    const controller = new AbortController();

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        controller.abort();

        const abortErr = new Error('Request aborted');

        abortErr.name = 'AbortError';
        Object.assign(abortErr, {
          [REQUEST_BODY_SETTLED_KEY]: 'not a promise',
        });

        return Promise.reject(abortErr);
      },
    };

    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    })
      .post('/upload')
      .json({ a: 1 })
      .signal(controller.signal)
      .send();

    expect(response.isCanceled).toBe(true);
    expect(response.requestBodySettled).toBeUndefined();
  });

  test('rejects browser XHR redirect handling when explicitly enabled', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    const adapter: HTTPAdapter = {
      getType: () => 'xhr',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    expect(() => new HTTPClient({ adapter, followRedirects: true })).toThrow(
      /redirect handling is not supported with XHRAdapter/i,
    );
  });

  test('validates and keeps one read of each constructor config field', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};
    (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

    const adapter: HTTPAdapter = {
      getType: () => 'xhr',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };
    const reads = { followRedirects: 0, maxRedirects: 0, baseURL: 0 };
    // Each getter answers differently once it has been read: a client that reads a
    // field again after validating it keeps a value the validation never saw - here,
    // redirect following on XHR, which construction exists to refuse.
    const config = {
      adapter,
      get followRedirects(): boolean {
        return ++reads.followRedirects > 1;
      },
      get maxRedirects(): number | undefined {
        return ++reads.maxRedirects > 1 ? 0 : undefined;
      },
      get baseURL(): string {
        return ++reads.baseURL > 1 ? 'not a url' : 'https://example.com';
      },
    };

    const client = new HTTPClient(config);
    const kept = (
      client as unknown as {
        _config: {
          followRedirects: boolean;
          maxRedirects: number;
          baseURL?: string;
        };
      }
    )._config;

    expect(reads).toEqual({ followRedirects: 1, maxRedirects: 1, baseURL: 1 });
    expect(kept.followRedirects).toBe(false);
    expect(kept.maxRedirects).toBe(DEFAULT_MAX_REDIRECTS);
    expect(kept.baseURL).toBe('https://example.com');
  });

  test('allows browser XHR adapter when followRedirects is false', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};
    (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

    const adapter: HTTPAdapter = {
      getType: () => 'xhr',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    expect(
      () =>
        new HTTPClient({
          adapter,
          followRedirects: false,
        }),
    ).not.toThrow();
  });

  test('rejects browser XHR maxRedirects without followRedirects: true', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    const adapter: HTTPAdapter = {
      getType: () => 'xhr',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    expect(
      () =>
        new HTTPClient({
          adapter,
          followRedirects: false,
          maxRedirects: -1,
        }),
    ).toThrow(/maxRedirects requires followRedirects: true/i);
  });

  test('rejects cookieJar with browser XHR adapter at construction time', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};
    (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

    const adapter: HTTPAdapter = {
      getType: () => 'xhr',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    expect(
      () => new HTTPClient({ adapter, cookieJar: new CookieJar() }),
    ).toThrow(/cookieJar is not supported with XHRAdapter/i);
  });

  test('rejects userAgent with browser XHR adapter at construction time', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};
    (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

    const adapter: HTTPAdapter = {
      getType: () => 'xhr',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    expect(
      () => new HTTPClient({ adapter, userAgent: 'test-agent/1.0' }),
    ).toThrow(/userAgent is not supported with XHRAdapter/i);
  });

  test('rejects Node adapter in browser environments at construction time', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    expect(() => new HTTPClient({ adapter })).toThrow(
      /Node adapter is not supported in browser environments/i,
    );
  });

  test('allows Mock adapter in browser environments', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    expect(
      () =>
        new HTTPClient({
          adapter,
          cookieJar: new CookieJar(),
          userAgent: 'test-agent/1.0',
        }),
    ).not.toThrow();
  });

  test('still allows cookieJar and userAgent outside browser environments', () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

    const fetchAdapter: HTTPAdapter = {
      getType: () => 'fetch',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    const xhrAdapter: HTTPAdapter = {
      getType: () => 'xhr',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    expect(
      () =>
        new HTTPClient({
          adapter: fetchAdapter,
          cookieJar: new CookieJar(),
          userAgent: 'test-agent/1.0',
        }),
    ).not.toThrow();

    expect(
      () =>
        new HTTPClient({
          adapter: xhrAdapter,
          cookieJar: new CookieJar(),
          userAgent: 'test-agent/1.0',
        }),
    ).not.toThrow();
  });
});

describe('HTTPClient — query params', () => {
  test('sends query params via .params()', async () => {
    const client = makeClient();
    const res = await client
      .get('/api/query')
      .params({ foo: 'bar', num: 42 })
      .send<{ params: Record<string, unknown> }>();

    expect(res.body.params.foo).toBe('bar');
    expect(res.body.params.num).toBe('42');
  });

  test('preserves array query params serialized by qs', async () => {
    const client = makeClient();
    const res = await client
      .get('/api/query')
      .params({ tags: ['alpha', 'beta'], filter: { state: 'open' } })
      .send<{
        params: { tags: string[]; filter: { state: string } };
      }>();

    expect(res.body.params.tags).toEqual(['alpha', 'beta']);
    expect(res.body.params.filter.state).toBe('open');
  });

  test('serializes array and object params before they reach the adapter', async () => {
    let capturedURL = '';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        capturedURL = request.requestURL;

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({
      baseURL: 'https://example.com',
      adapter,
    });

    await client
      .get('/api/query')
      .params({ tags: ['alpha', 'beta'], filter: { state: 'open' } })
      .send();

    expect(capturedURL).toStartWith('https://example.com/api/query?');
    expect(capturedURL).toContain('tags%5B0%5D=alpha');
    expect(capturedURL).toContain('tags%5B1%5D=beta');
    expect(capturedURL).toContain('filter%5Bstate%5D=open');
  });

  test('keeps string params as strings even when they look like JSON', async () => {
    let capturedURL = '';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        capturedURL = request.requestURL;

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({
      baseURL: 'https://example.com',
      adapter,
    });

    await client
      .get('/api/query')
      .params({
        maybeArray: '["alpha","beta"]',
        maybeObject: '{"state":"open"}',
      })
      .send();

    expect(capturedURL).toContain('maybeArray=%5B%22alpha%22%2C%22beta%22%5D');
    expect(capturedURL).toContain('maybeObject=%7B%22state%22%3A%22open%22%7D');
  });
});

describe('HTTPClient — headers', () => {
  test('sends default headers', async () => {
    const client = makeClient({ defaultHeaders: { 'x-app': 'test-suite' } });
    const res = await client
      .get('/api/test')
      .send<{ headers: Record<string, string> }>();
    expect(res.body.headers['x-app']).toBe('test-suite');
  });

  test('per-request headers override defaults', async () => {
    const client = makeClient({ defaultHeaders: { 'x-version': '1' } });
    const res = await client
      .get('/api/test')
      .headers({ 'x-version': '2' })
      .send<{ headers: Record<string, string> }>();
    expect(res.body.headers['x-version']).toBe('2');
  });

  test('does not include x-local-client-request-id by default', async () => {
    const client = makeClient();
    const res = await client
      .get('/api/test')
      .send<{ headers: Record<string, string> }>();
    expect(res.body.headers['x-local-client-request-id']).toBeUndefined();
    expect(res.requestID).toBeDefined();
  });

  test('includes x-local-client-request-id when includeRequestID is enabled', async () => {
    const client = makeClient({ includeRequestID: true });
    const res = await client
      .get('/api/test')
      .send<{ headers: Record<string, string> }>();
    expect(res.body.headers['x-local-client-request-id']).toBeDefined();
  });

  test('applies explicit userAgent to mock adapters', async () => {
    let capturedHeaders: Record<string, string | string[]> = {};

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        capturedHeaders = request.headers;

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({
      adapter,
      userAgent: 'test-suite-agent/1.0',
    });

    await client.get('https://example.com/users').send();

    expect(capturedHeaders['user-agent']).toBe('test-suite-agent/1.0');
  });

  test('applies the default user-agent to mock adapters when none is configured', async () => {
    let capturedHeaders: Record<string, string | string[]> = {};

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        capturedHeaders = request.headers;

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    await client.get('https://example.com/users').send();

    expect(capturedHeaders['user-agent']).toBe(DEFAULT_USER_AGENT);
  });

  test('a user-agent removed in defaultHeaders sends none, and a sub-client inherits the removal until it sets one', async () => {
    const sent: Array<string | string[] | undefined> = [];
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sent.push(request.headers['user-agent']);

        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };
    const defaultHeaders: Record<string, string | null> = {
      'User-Agent': null,
    };
    const client = new HTTPClient({ adapter, defaultHeaders });
    // Copied when the client is built.
    defaultHeaders['User-Agent'] = 'changed';

    await client.get('https://example.com/a').send();
    await client
      .createSubClient({
        defaultHeadersStrategy: 'merge',
        defaultHeaders: { accept: 'text/plain' },
      })
      .get('https://example.com/b')
      .send();
    await client.createSubClient({}).get('https://example.com/c').send();
    await client
      .createSubClient({
        defaultHeadersStrategy: 'merge',
        defaultHeaders: null as never,
      })
      .get('https://example.com/c2')
      .send();
    await client
      .createSubClient({
        defaultHeadersStrategy: 'merge',
        defaultHeaders: { 'user-agent': 'sub/1.0' },
      })
      .get('https://example.com/d')
      .send();
    await client
      .createSubClient({ defaultHeaders: { accept: 'text/plain' } })
      .get('https://example.com/e')
      .send();

    expect(sent).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      'sub/1.0',
      DEFAULT_USER_AGENT,
    ]);
  });
});

describe('HTTPClient — response flags', () => {
  test('non-JSON response — isText: true, isJSON: false', async () => {
    const client = makeClient();
    const res = await client.get('/api/text').send<string>();
    expect(res.isText).toBe(true);
    expect(res.isJSON).toBe(false);
    expect(res.body).toBe('hello world');
  });

  test('204 no content — null body', async () => {
    const client = makeClient();
    const res = await client.get('/api/no-content').send();
    expect(res.status).toBe(204);
  });

  test('parses JSON from adapter bytes', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        }),
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const res = await client
      .get('https://example.com/json')
      .send<{ ok: boolean }>();

    expect(res.isJSON).toBe(true);
    expect(res.isText).toBe(false);
    expect(res.body.ok).toBe(true);
  });

  test('returns decoded text for invalid JSON bytes and marks parse error', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":'),
        }),
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const res = await client.get('https://example.com/bad-json').send<string>();

    expect(res.isJSON).toBe(false);
    expect(res.isParseError).toBe(true);
    expect(res.body).toBe('{"ok":');
  });

  test('keeps binary bytes untouched', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
          body: bytes,
        }),
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const res = await client
      .get('https://example.com/binary')
      .send<Uint8Array>();

    expect(res.contentType).toBe('binary');
    expect(res.isText).toBe(false);
    expect(res.isJSON).toBe(false);
    expect(res.body).toEqual(bytes);
  });
});

describe('HTTPClient — error responses', () => {
  test('400 is not a network error — returns status 400', async () => {
    const client = makeClient({ followRedirects: true });
    const res = await client.get('/api/bad-request').send<{ error: string }>();
    expect(res.status).toBe(400);
    expect(res.isNetworkError).toBe(false);
    expect(res.isJSON).toBe(true);
  });

  test('500 is not a network error — returns status 500', async () => {
    const client = makeClient({ followRedirects: true });
    const res = await client.get('/api/error').send<{ error: string }>();
    expect(res.status).toBe(500);
    expect(res.isNetworkError).toBe(false);
  });
});

describe('HTTPClient — cancellation', () => {
  test('AbortSignal cancellation — isCanceled: true, status: 0', async () => {
    const client = makeClient({ followRedirects: true });
    const controller = new AbortController();
    controller.abort();

    const res = await client.get('/api/slow').signal(controller.signal).send();
    expect(res.status).toBe(0);
    expect(res.isCanceled).toBe(true);
    expect(res.isFailed).toBe(true);
  });

  test('AbortSignal aborted with string reason surfaces cancelReason on the error', async () => {
    const client = makeClient();
    const controller = new AbortController();
    controller.abort('user_navigated_away');

    const builder = client.get('/api/slow').signal(controller.signal);
    const res = await builder.send();

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('user_navigated_away');
  });

  test('AbortSignal aborted without a reason produces no cancelReason', async () => {
    const client = makeClient();
    const controller = new AbortController();
    controller.abort();

    const builder = client.get('/api/slow').signal(controller.signal);
    await builder.send();

    expect(builder.error?.cancelReason).toBeUndefined();
  });

  test('a throwing AbortSignal reason getter cannot replace cancellation', async () => {
    const client = makeClient();
    const controller = new AbortController();

    Object.defineProperty(controller.signal, 'reason', {
      configurable: true,
      get: () => {
        throw new Error('reason getter');
      },
    });
    controller.abort('hidden');

    const builder = client.get('/api/slow').signal(controller.signal);
    const response = await builder.send();

    expect(response.isCanceled).toBe(true);
    expect(builder.error?.code).toBe('canceled');
    expect(builder.error?.cancelReason).toBeUndefined();
  });

  test('pre-aborted AbortSignal short-circuits before interceptors and adapter dispatch', async () => {
    let adapterCalls = 0;
    let interceptorCalls = 0;
    const errorCodes: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        adapterCalls++;
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor((req) => {
      interceptorCalls++;
      return req;
    });
    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const controller = new AbortController();
    controller.abort();

    const builder = client
      .get('https://example.com/slow')
      .signal(controller.signal);
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isCanceled).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(res.initialURL).toBe('https://example.com/slow');
    expect(res.requestURL).toBe('https://example.com/slow');
    expect(res.wasRedirectDetected).toBe(false);
    expect(res.wasRedirectFollowed).toBe(false);
    expect(res.redirectHistory).toEqual([]);
    expect(adapterCalls).toBe(0);
    expect(interceptorCalls).toBe(0);
    expect(builder.attemptCount).toBe(0);
    expect(builder.state).toBe('canceled');
    expect(errorCodes).toEqual(['canceled']);
  });

  test('client.cancel(requestID) cancels a specific in-flight request', async () => {
    const client = makeClient();
    const builder = client.get('/api/slow');
    const promise = builder.send();

    client.cancel(builder.requestID);

    const res = await promise;
    expect(res.status).toBe(0);
    expect(res.isCanceled).toBe(true);
    expect(res.isFailed).toBe(true);
  });

  test('builder.cancel() cancels the request', async () => {
    const client = makeClient();
    const builder = client.get('/api/slow');
    const promise = builder.send();

    // Cancel immediately after sending
    setTimeout(() => builder.cancel(), 10);

    const res = await promise;
    expect(res.status).toBe(0);
    expect(res.isCanceled).toBe(true);
    expect(res.isFailed).toBe(true);
  });

  test('a cancel while the request is set up never reaches the adapter', async () => {
    for (const where of ['cookie jar', 'send read', 'built-in mark'] as const) {
      let sends = 0;
      let cancelResult: string | undefined;
      const send = (): Promise<AdapterResponse> => {
        sends++;
        return Promise.resolve({ status: 200, headers: {}, body: null });
      };
      class CancelingJar extends CookieJar {
        public override getCookieHeaderString(url: string): string {
          if (where === 'cookie jar') {
            cancelResult = builder.cancel('setup');
          }
          return super.getCookieHeaderString(url);
        }
      }
      const adapter = {
        getType: () => 'node' as const,
        get send() {
          if (where === 'send read') {
            cancelResult = builder.cancel('setup');
          }
          return send;
        },
        // Read by the client to tell a built-in adapter's `send` from another's.
        get [Symbol.for('lifecycleion.builtInNetworkSend.v1')]() {
          if (where === 'built-in mark') {
            cancelResult = builder.cancel('setup');
          }
          return undefined;
        },
      };
      const client = new HTTPClient({
        adapter: adapter as unknown as HTTPAdapter,
        baseURL: 'https://example.com',
        cookieJar: new CancelingJar(),
      });
      const builder = client.get('/start');
      const response = await builder.send();

      expect(cancelResult).toBe('canceled');
      expect(sends).toBe(0);
      expect(response.isCanceled).toBe(true);
      expect(builder.error?.cancelReason).toBe('setup');
    }
  });

  test('client.cancelAll() cancels all in-flight requests', async () => {
    const client = makeClient();
    const builders = [client.get('/api/slow'), client.get('/api/slow')];

    const promises = builders.map((b) => b.send());
    setTimeout(() => client.cancelAll(), 10);

    const results = await Promise.all(promises);
    for (const res of results) {
      expect(res.status).toBe(0);
      expect(res.isCanceled).toBe(true);
      expect(res.isFailed).toBe(true);
    }
  });

  test('client.cancelAllWithLabel() cancels labeled requests only', async () => {
    const client = makeClient();
    const labeled = client.get('/api/slow').label('cancel-me');
    const unlabeled = client.get('/api/slow');

    const [p1, p2] = [labeled.send(), unlabeled.send()];

    setTimeout(() => client.cancelAllWithLabel('cancel-me'), 10);

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.isCanceled).toBe(true);
    expect(res1.isFailed).toBe(true);
    // unlabeled may or may not finish — just check it didn't get canceled by the label stop
    expect(res2.isCanceled).toBe(false);
  });

  test('builder.cancel(reason) surfaces cancelReason on the error', async () => {
    const client = makeClient();
    const builder = client.get('/api/slow');
    const promise = builder.send();
    setTimeout(() => builder.cancel('user_navigated_away'), 10);
    const res = await promise;

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('user_navigated_away');
  });

  test('builder.cancel() without reason produces no cancelReason', async () => {
    const client = makeClient();
    const builder = client.get('/api/slow');
    const promise = builder.send();
    setTimeout(() => builder.cancel(), 10);
    await promise;

    expect(builder.error?.cancelReason).toBeUndefined();
  });

  test('client.cancel(requestID, reason) surfaces cancelReason on the error', async () => {
    const client = makeClient();
    const builder = client.get('/api/slow');
    const promise = builder.send();
    client.cancel(builder.requestID, 'shutdown');
    const res = await promise;

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('shutdown');
  });

  test('client.cancelAll(reason) surfaces cancelReason on all canceled requests', async () => {
    const client = makeClient();
    const b1 = client.get('/api/slow');
    const b2 = client.get('/api/slow');
    const [p1, p2] = [b1.send(), b2.send()];
    setTimeout(() => client.cancelAll('app_shutdown'), 10);
    await Promise.all([p1, p2]);

    expect(b1.error?.cancelReason).toBe('app_shutdown');
    expect(b2.error?.cancelReason).toBe('app_shutdown');
  });

  test('client.cancelAllWithLabel(label, reason) surfaces cancelReason on matching requests', async () => {
    const client = makeClient();
    const labeled = client.get('/api/slow').label('upload');
    const unlabeled = client.get('/api/slow');
    const [p1, p2] = [labeled.send(), unlabeled.send()];
    setTimeout(() => client.cancelAllWithLabel('upload', 'quota_exceeded'), 10);
    const [res1] = await Promise.all([p1, p2]);

    expect(res1.isCanceled).toBe(true);
    expect(labeled.error?.cancelReason).toBe('quota_exceeded');
  });

  test('client.cancelOwn(reason) surfaces cancelReason on the client own requests', async () => {
    const client = makeClient();
    const builder = client.get('/api/slow');
    const promise = builder.send();
    setTimeout(() => client.cancelOwn('component_unmounted'), 10);
    const res = await promise;

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('component_unmounted');
  });

  test('client.cancelOwnWithLabel(label, reason) surfaces cancelReason on matching requests', async () => {
    const client = makeClient();
    const labeled = client.get('/api/slow').label('poll');
    const unlabeled = client.get('/api/slow');
    const [p1, p2] = [labeled.send(), unlabeled.send()];
    setTimeout(() => client.cancelOwnWithLabel('poll', 'tab_hidden'), 10);
    const [res1] = await Promise.all([p1, p2]);

    expect(res1.isCanceled).toBe(true);
    expect(labeled.error?.cancelReason).toBe('tab_hidden');
  });
});

describe('HTTPClient — cancel reason via AbortError-throwing adapters', () => {
  // These tests use a mock adapter that delays and throws a real AbortError
  // (the same pattern as XHRAdapter and NodeAdapter) to confirm that cancel
  // reasons are surfaced via cancelSignal.reason even when the adapter does
  // NOT propagate signal.reason through the thrown error.
  function makeAbortErrorAdapter() {
    const adapter: HTTPAdapter = {
      getType: () => 'mock' as const,
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        if (_request.signal?.aborted) {
          const err = new Error('Request aborted');
          err.name = 'AbortError';
          return Promise.reject(err);
        }

        return new Promise<AdapterResponse>((_resolve, reject) => {
          _request.signal?.addEventListener('abort', () => {
            // Always throw a plain AbortError — does NOT include signal.reason,
            // matching what XHRAdapter and NodeAdapter do.
            const err = new Error('Request aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
    };

    return { adapter };
  }

  test('string cancel reason surfaces via cancelSignal.reason even when adapter throws plain AbortError', async () => {
    const { adapter } = makeAbortErrorAdapter();
    const client = new HTTPClient({ adapter });
    const builder = client.get('https://example.com/slow');
    const promise = builder.send();
    setTimeout(() => builder.cancel('user_navigated_away'), 10);
    const res = await promise;

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('user_navigated_away');
  });

  test('cancelAll with reason surfaces via cancelSignal.reason for AbortError-throwing adapter', async () => {
    const { adapter } = makeAbortErrorAdapter();
    const client = new HTTPClient({ adapter });
    const b1 = client.get('https://example.com/slow');
    const b2 = client.get('https://example.com/slow');
    const [p1, p2] = [b1.send(), b2.send()];
    setTimeout(() => client.cancelAll('app_shutdown'), 10);
    await Promise.all([p1, p2]);

    expect(b1.error?.cancelReason).toBe('app_shutdown');
    expect(b2.error?.cancelReason).toBe('app_shutdown');
  });

  test('external AbortSignal reason is preserved when AbortSignal.any is unavailable', async () => {
    const { adapter } = makeAbortErrorAdapter();
    const client = new HTTPClient({ adapter });
    const controller = new AbortController();
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );

    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });

    try {
      const builder = client
        .get('https://example.com/slow')
        .signal(controller.signal);
      const promise = builder.send();
      setTimeout(() => controller.abort('user_navigated_away'), 10);
      const res = await promise;

      expect(res.isCanceled).toBe(true);
      expect(builder.error?.cancelReason).toBe('user_navigated_away');
    } finally {
      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  });

  test('an unreadable abort reason yields the platform default', async () => {
    // A reason whose getter throws is read as `undefined` and forwarded as
    // such. That is the correct end state, not a degradation: `abort(undefined)`
    // does not pin the reason to `undefined` — the spec normalizes it to a
    // freshly minted AbortError, the same value a bare `abort()` produces. This
    // pins that down, so nobody "fixes" the guarded read into forwarding a
    // sentinel or a reason the source signal never had.
    let observedReason: unknown = 'not captured';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: async (request: AdapterRequest): Promise<AdapterResponse> => {
        await new Promise<void>((resolve) => {
          request.signal?.addEventListener('abort', () => {
            observedReason = request.signal?.reason;
            resolve();
          });
        });

        const error = new Error('Aborted');
        error.name = 'AbortError';
        throw error;
      },
    };

    const client = new HTTPClient({ adapter });
    const controller = new AbortController();
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );

    // Force the manual composition path — AbortSignal.any does its own
    // propagation and never consults this code.
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });

    try {
      const builder = client
        .get('https://example.com/slow')
        .signal(controller.signal);
      const promise = builder.send();

      setTimeout(() => {
        // A reason nobody can read: the getter throws on every access.
        Object.defineProperty(controller.signal, 'reason', {
          get: () => {
            throw new Error('reason is not readable');
          },
          configurable: true,
        });
        controller.abort();
      }, 10);

      const res = await promise;

      expect(res.isCanceled).toBe(true);
      // The composed signal carries a real AbortError, never a bare `undefined`
      // and never a stand-in of the client's own invention.
      expect(observedReason).toBeInstanceOf(Error);
      expect((observedReason as Error).name).toBe('AbortError');
      expect(builder.error?.cancelReason).toBeUndefined();
    } finally {
      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  });

  test('a caller signal reused across sends is left with no abort listener when AbortSignal.any is unavailable', async () => {
    // The fallback composition adds a `{ once: true }` listener to the caller's signal per
    // `send()`. Left on after a success, a signal reused for the life of a page or a
    // worker would gather one listener per request until the runtime's listener-count
    // warning fired. Every request releases the listeners it added when it ends, so the
    // count is measured net of removals.
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: async (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL.endsWith('/slow')) {
          await new Promise<void>((resolve) => {
            request.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });

          const error = new Error('Aborted');
          error.name = 'AbortError';
          throw error;
        }

        return { status: 200, headers: {}, body: null };
      },
    };
    const client = new HTTPClient({ adapter });
    const controller = new AbortController();
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );
    const addEventListenerSpy = spyOn(controller.signal, 'addEventListener');
    const removeEventListenerSpy = spyOn(
      controller.signal,
      'removeEventListener',
    );
    const countAbortCalls = (calls: unknown[][]): number =>
      calls.filter((call) => call[0] === 'abort').length;
    const abortListenersAdded = (): number =>
      countAbortCalls(addEventListenerSpy.mock.calls);
    const abortListenersOutstanding = (): number =>
      abortListenersAdded() -
      countAbortCalls(removeEventListenerSpy.mock.calls);

    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });

    try {
      for (let i = 0; i < 25; i += 1) {
        const res = await client
          .get(`https://example.com/ok/${i}`)
          .signal(controller.signal)
          .send();

        expect(res.status).toBe(200);
      }

      // One per request while it ran, none left behind after.
      expect(abortListenersAdded()).toBe(25);
      expect(abortListenersOutstanding()).toBe(0);

      // And the next request still hears the abort, with the caller's reason intact.
      const builder = client
        .get('https://example.com/slow')
        .signal(controller.signal);
      const promise = builder.send();
      setTimeout(() => controller.abort('user_navigated_away'), 10);
      const res = await promise;

      expect(res.isCanceled).toBe(true);
      expect(builder.error?.cancelReason).toBe('user_navigated_away');
      expect(abortListenersOutstanding()).toBe(0);
    } finally {
      addEventListenerSpy.mockRestore();
      removeEventListenerSpy.mockRestore();

      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  });

  test('a caller signal reused across sends whose uploads never settle is let go once each upload has been quiet for ten seconds, when AbortSignal.any is unavailable', async () => {
    // A custom adapter that answers and leaves `requestBodySettled` pending for good.
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
          requestBodySettled: new Promise(() => {}),
        }),
    };
    const client = new HTTPClient({ adapter, timeout: 300 });
    const controller = new AbortController();
    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
    };
    jest.useFakeTimers();
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );
    const addEventListenerSpy = spyOn(controller.signal, 'addEventListener');
    const removeEventListenerSpy = spyOn(
      controller.signal,
      'removeEventListener',
    );
    const countAbortCalls = (calls: unknown[][]): number =>
      calls.filter((call) => call[0] === 'abort').length;
    const abortListenersOutstanding = (): number =>
      countAbortCalls(addEventListenerSpy.mock.calls) -
      countAbortCalls(removeEventListenerSpy.mock.calls);

    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });

    try {
      for (let i = 0; i < 12; i += 1) {
        const res = await client
          .post(`https://example.com/upload/${i}`, { body: 'x' })
          .signal(controller.signal)
          .send();

        expect(res.status).toBe(200);
      }

      // Kept while each upload might still be going out - past the request's timeout, as
      // NodeAdapter lets a live upload pause for longer - so an abort still reaches it.
      jest.advanceTimersByTime(9_000);
      await flushMicrotasks();
      expect(abortListenersOutstanding()).toBe(12);

      jest.advanceTimersByTime(1_100);
      await flushMicrotasks();
      expect(abortListenersOutstanding()).toBe(0);
    } finally {
      jest.useRealTimers();
      addEventListenerSpy.mockRestore();
      removeEventListenerSpy.mockRestore();

      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  });

  test('a caller abort reaches an upload quiet for longer than the timeout after send() answers, when AbortSignal.any is unavailable', async () => {
    // A pause NodeAdapter lets a live upload take after an early answer.
    let adapterSignal: AbortSignal | undefined;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        adapterSignal = request.signal;

        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
          requestBodySettled: new Promise((resolve) => {
            request.signal?.addEventListener(
              'abort',
              () => resolve(new Error('upload aborted')),
              { once: true },
            );
          }),
        });
      },
    };
    const client = new HTTPClient({ adapter, timeout: 100 });
    const controller = new AbortController();
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );

    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });

    try {
      const res = await client
        .post('https://example.com/upload', { body: 'x' })
        .signal(controller.signal)
        .send();

      expect(res.status).toBe(200);

      await Bun.sleep(300);
      controller.abort();

      expect(adapterSignal?.aborted).toBe(true);
    } finally {
      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  });

  test('a caller abort reaches an upload still going out after an answer slower than the release wait, when AbortSignal.any is unavailable', async () => {
    // Answered past the ten seconds the listeners are kept for, with no timeout and no
    // upload progress: the wait counts from the answer, not the dispatch.
    let adapterSignal: AbortSignal | undefined;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        adapterSignal = request.signal;

        return new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              status: 200,
              headers: {},
              body: null,
              requestBodySettled: new Promise(() => {}),
            });
          }, 10_100);
        });
      },
    };
    const client = new HTTPClient({ adapter, timeout: 0 });
    const controller = new AbortController();
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );
    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
    };

    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });
    jest.useFakeTimers();

    try {
      const pending = client
        .post('https://example.com/upload', { body: 'x' })
        .signal(controller.signal)
        .send();
      await flushMicrotasks();
      jest.advanceTimersByTime(10_100);
      const res = await pending;

      expect(res.status).toBe(200);

      jest.advanceTimersByTime(100);
      await flushMicrotasks();
      controller.abort();

      expect(adapterSignal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();

      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  });

  test('a caller abort reaches an upload still going out after slow final observers, the release wait counting again from when send() answers, when AbortSignal.any is unavailable', async () => {
    let adapterSignal: AbortSignal | undefined;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        adapterSignal = request.signal;

        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
          requestBodySettled: new Promise(() => {}),
        });
      },
    };
    const client = new HTTPClient({ adapter, timeout: 0 });
    // Five seconds into the ten the listeners are kept for.
    client.addResponseObserver(
      () => new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      { phases: ['final'] },
    );
    const controller = new AbortController();
    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
    };

    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });
    jest.useFakeTimers();

    try {
      const pending = client
        .post('https://example.com/upload', { body: 'x' })
        .signal(controller.signal)
        .send();
      await flushMicrotasks();
      jest.advanceTimersByTime(5_000);
      const res = await pending;

      expect(res.status).toBe(200);

      // Twelve seconds after the request settled, seven after send() answered.
      jest.advanceTimersByTime(7_000);
      await flushMicrotasks();
      controller.abort();

      expect(adapterSignal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a process whose last request left an upload unsettled exits without waiting to release its listeners, when AbortSignal.any is unavailable', async () => {
    const script = `
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
    const { HTTPClient } = await import(${JSON.stringify(`${import.meta.dir}/http-client.ts`)});
    const adapter = {
      getType: () => 'mock',
      send: () => Promise.resolve({
        status: 200, headers: {}, body: null,
        requestBodySettled: new Promise(() => {}),
      }),
    };
    await new HTTPClient({ adapter, timeout: 60_000 })
      .post('https://example.com/upload', { body: 'x' })
      .signal(new AbortController().signal)
      .send();
  `;
    const child = Bun.spawn([process.execPath, '--eval', script], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    // Room for a slow start, and far short of the 60 s timeout, which is also how long the
    // listeners are kept: a process that waits for them cannot exit before it is killed.
    const killer = setTimeout(() => child.kill(), 8000);
    const [stderr, code] = await Promise.all([
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(killer);

    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  }, 15_000);

  test('a retry chain leaves no abort listener on any signal when AbortSignal.any is unavailable', async () => {
    // The same release covers the per-attempt composition: every attempt composes the
    // request's cancel signal - itself a composition, so the caller's signal never sees
    // these - with its own timeout signal, which would otherwise leave one listener per
    // attempt on that cancel signal for as long as the signal lived. Counted per signal
    // across the whole send, at the prototype, since the cancel signal is internal, and
    // net of removals: the request takes every one of them off when it ends. Within a
    // request the count still grows by one per attempt, which is the bounded case this
    // accepts.
    let attempts = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> => {
        attempts += 1;

        return Promise.resolve({
          status: attempts < 15 ? 503 : 200,
          headers: {},
          body: null,
        });
      },
    };
    const client = new HTTPClient({ adapter });
    const controller = new AbortController();
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );
    const addDescriptor = Object.getOwnPropertyDescriptor(
      EventTarget.prototype,
      'addEventListener',
    );
    const removeDescriptor = Object.getOwnPropertyDescriptor(
      EventTarget.prototype,
      'removeEventListener',
    );

    if (addDescriptor === undefined || removeDescriptor === undefined) {
      throw new Error('EventTarget.prototype listener methods are missing');
    }

    const abortListenersPerSignal = new Map<AbortSignal, number>();
    const originalAdd = addDescriptor.value as (
      this: EventTarget,
      ...args: Parameters<EventTarget['addEventListener']>
    ) => void;
    const originalRemove = removeDescriptor.value as (
      this: EventTarget,
      ...args: Parameters<EventTarget['removeEventListener']>
    ) => void;
    const count = (signal: EventTarget, delta: number): void => {
      if (signal instanceof AbortSignal) {
        abortListenersPerSignal.set(
          signal,
          (abortListenersPerSignal.get(signal) ?? 0) + delta,
        );
      }
    };

    Object.defineProperty(EventTarget.prototype, 'addEventListener', {
      ...addDescriptor,
      value: function countingAddEventListener(
        this: EventTarget,
        ...args: Parameters<EventTarget['addEventListener']>
      ): void {
        if (args[0] === 'abort') {
          count(this, 1);
        }

        Reflect.apply(originalAdd, this, args);
      },
    });
    Object.defineProperty(EventTarget.prototype, 'removeEventListener', {
      ...removeDescriptor,
      value: function countingRemoveEventListener(
        this: EventTarget,
        ...args: Parameters<EventTarget['removeEventListener']>
      ): void {
        if (args[0] === 'abort') {
          count(this, -1);
        }

        Reflect.apply(originalRemove, this, args);
      },
    });

    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });

    try {
      const res = await client
        .get('https://example.com/flaky')
        .signal(controller.signal)
        .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 20, delayMS: 0 })
        .send();

      expect(res.status).toBe(200);
      expect(attempts).toBe(15);
      // Some signal was composed into every attempt, so the release was exercised.
      expect(abortListenersPerSignal.size).toBeGreaterThanOrEqual(15);
      expect(Math.max(...abortListenersPerSignal.values())).toBe(0);
    } finally {
      Object.defineProperty(
        EventTarget.prototype,
        'addEventListener',
        addDescriptor,
      );
      Object.defineProperty(
        EventTarget.prototype,
        'removeEventListener',
        removeDescriptor,
      );

      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  });

  test('a caller signal that outlives hundreds of requests still delivers an abort', async () => {
    // A source that outlives hundreds of finished requests, each of which released
    // its listener, with a full collection forced in between where the runtime offers
    // one: the request still in flight must still be canceled, with the caller's
    // reason, and nothing released earlier may interfere.
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: async (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL.endsWith('/slow')) {
          await new Promise<void>((resolve) => {
            request.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });

          const error = new Error('Aborted');
          error.name = 'AbortError';
          throw error;
        }

        return { status: 200, headers: {}, body: null };
      },
    };
    const client = new HTTPClient({ adapter });
    const controller = new AbortController();
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );

    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });

    try {
      for (let i = 0; i < 300; i += 1) {
        await client
          .get(`https://example.com/ok/${i}`)
          .signal(controller.signal)
          .send();
      }

      const bun = (globalThis as { Bun?: { gc?: (force: boolean) => void } })
        .Bun;

      bun?.gc?.(true);

      const builder = client
        .get('https://example.com/slow')
        .signal(controller.signal);
      const promise = builder.send();

      setTimeout(() => controller.abort('after_gc'), 10);

      const res = await promise;

      expect(res.isCanceled).toBe(true);
      expect(builder.error?.cancelReason).toBe('after_gc');
    } finally {
      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  });

  test('a caller signal whose listener registration throws leaves nothing attached when AbortSignal.any is unavailable', async () => {
    // Two gaps the release list had: the caller's signal was composed before the `try`
    // whose `finally` runs the releasers, and the releaser was pushed only after both
    // listeners were attached. A signal that accepts the first listener and throws on
    // the second - here the internal controller's signal is the second - therefore left
    // the first attached forever. The throw itself surfaces to the caller - a signal
    // that refuses listeners is not something the client papers over - and the caller's
    // signal is left exactly as it was found.
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({ status: 200, headers: {}, body: null }),
    };
    const client = new HTTPClient({ adapter });
    const controller = new AbortController();
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );
    const addDescriptor = Object.getOwnPropertyDescriptor(
      EventTarget.prototype,
      'addEventListener',
    );

    if (addDescriptor === undefined) {
      throw new Error('EventTarget.prototype.addEventListener is missing');
    }

    const originalAdd = addDescriptor.value as (
      this: EventTarget,
      ...args: Parameters<EventTarget['addEventListener']>
    ) => void;
    const addSpy = spyOn(controller.signal, 'addEventListener');
    const removeSpy = spyOn(controller.signal, 'removeEventListener');
    let abortListenersAttachedElsewhere = 0;

    // Every signal other than the caller's refuses an abort listener, so the second
    // attach inside `_composeSignals` throws after the first has landed on the caller's.
    Object.defineProperty(EventTarget.prototype, 'addEventListener', {
      ...addDescriptor,
      value: function refusingAddEventListener(
        this: EventTarget,
        ...args: Parameters<EventTarget['addEventListener']>
      ): void {
        if (
          args[0] === 'abort' &&
          this instanceof AbortSignal &&
          this !== controller.signal
        ) {
          abortListenersAttachedElsewhere += 1;
          throw new Error('no listeners here');
        }

        Reflect.apply(originalAdd, this, args);
      },
    });

    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });

    try {
      let thrown: unknown;

      try {
        await client
          .get('https://example.com/ok')
          .signal(controller.signal)
          .send();
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe('no listeners here');

      expect(abortListenersAttachedElsewhere).toBeGreaterThan(0);

      const added = addSpy.mock.calls.filter((call) => call[0] === 'abort');
      const removed = removeSpy.mock.calls.filter(
        (call) => call[0] === 'abort',
      );

      expect(added.length).toBe(1);
      expect(removed.length).toBe(added.length);
      // The listener taken off is the one put on.
      expect(removed[0]?.[1]).toBe(added[0]?.[1]);
    } finally {
      Object.defineProperty(
        EventTarget.prototype,
        'addEventListener',
        addDescriptor,
      );
      addSpy.mockRestore();
      removeSpy.mockRestore();

      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  });

  test('no cancelReason when cancel called without reason via AbortError-throwing adapter', async () => {
    const { adapter } = makeAbortErrorAdapter();
    const client = new HTTPClient({ adapter });
    const builder = client.get('https://example.com/slow');
    const promise = builder.send();
    setTimeout(() => builder.cancel(), 10);
    await promise;

    expect(builder.error?.cancelReason).toBeUndefined();
  });
});

describe('HTTPClient — adapter marker flags', () => {
  // A marker is the only thing standing between an arbitrary thrown value and a
  // branch meant for a tag an adapter deliberately set — for the stream-abort
  // one, that branch also writes to the cookie jar. So a marker is trusted only
  // when it reads exactly `true`, which is what every adapter writes.
  // Throws rather than rejecting, so the parameter can stay `unknown`: what an
  // adapter hands back is not always an Error, and that is part of what these
  // tests cover.
  function makeThrowingAdapter(error: unknown): HTTPAdapter {
    return {
      getType: () => 'mock' as const,
      send: (): Promise<AdapterResponse> =>
        Promise.resolve().then(() => {
          throw error;
        }),
    };
  }

  /** Response metadata of the kind a genuine tagged abort carries. */
  const staleMetadata = {
    [STREAM_ABORT_STATUS_KEY]: 503,
    [STREAM_ABORT_HEADERS_KEY]: { 'set-cookie': ['stale=1; Path=/'] },
  };

  test('a marker set to false is not a stream abort, and its cookies are not stored', async () => {
    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter: makeThrowingAdapter(
        Object.assign(new Error('boom'), {
          [RESPONSE_STREAM_ABORT_FLAG]: false,
          ...staleMetadata,
        }),
      ),
      baseURL: 'http://api.test',
      cookieJar: jar,
    });

    const response = await client.get('/x').send();

    // Testing for the property rather than its value classified an ordinary
    // adapter error as a terminal stream failure, and filed the Set-Cookie it
    // happened to carry under this request's URL.
    expect(response.isStreamError).toBe(false);
    expect(response.status).toBe(0);
    expect(jar.getCookiesFor('http://api.test/')).toHaveLength(0);
  });

  test('a marker whose getter throws is treated as untagged', async () => {
    const hostile = new Error('boom');

    Object.defineProperty(hostile, RESPONSE_STREAM_ABORT_FLAG, {
      get() {
        throw new Error('nope');
      },
    });
    Object.assign(hostile, staleMetadata);

    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter: makeThrowingAdapter(hostile),
      baseURL: 'http://api.test',
      cookieJar: jar,
    });

    // An unguarded read would let the getter escape the classifier that exists
    // to normalize the failure.
    const response = await client.get('/x').send();

    expect(response.isStreamError).toBe(false);
    expect(response.status).toBe(0);
    expect(jar.getCookiesFor('http://api.test/')).toHaveLength(0);
  });

  test('a throwing Error.name getter does not escape abort classification', async () => {
    const hostile = new Error('adapter failed');
    Object.defineProperty(hostile, 'name', {
      get(): never {
        throw new Error('hostile name getter');
      },
    });

    const builder = new HTTPClient({
      adapter: makeThrowingAdapter(hostile),
    }).get('https://example.com/x');
    const response = await builder.send();

    expect(response.isCanceled).toBe(false);
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.cause).toBe(hostile);
  });

  test('a hostile Proxy rejection cannot escape error normalization', async () => {
    const hostile = new Proxy(
      {},
      {
        get(): never {
          throw new Error('hostile get trap');
        },
        getPrototypeOf(): never {
          throw new Error('hostile prototype trap');
        },
      },
    );
    const builder = new HTTPClient({
      adapter: makeThrowingAdapter(hostile),
    }).get('https://example.com/x');
    const response = await builder.send();

    expect(response.isCanceled).toBe(false);
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.cause?.message).toBe(
      'Non-error value thrown: unknown value',
    );
  });

  test('throwing stream metadata getters cannot replace a caller cancellation', async () => {
    const hostileFields = [
      STREAM_ABORT_STATUS_KEY,
      STREAM_ABORT_HEADERS_KEY,
      EFFECTIVE_REQUEST_HEADERS_KEY,
    ] as const;

    for (const hostileField of hostileFields) {
      const controller = new AbortController();
      const abortError = Object.assign(new Error('Request aborted'), {
        name: 'AbortError',
        [RESPONSE_STREAM_ABORT_FLAG]: true,
        [STREAM_ABORT_STATUS_KEY]: 200,
        [STREAM_ABORT_HEADERS_KEY]: {},
      });

      Object.defineProperty(abortError, hostileField, {
        get(): never {
          throw new Error(`hostile ${String(hostileField)} getter`);
        },
        configurable: true,
      });

      const adapter: HTTPAdapter = {
        getType: () => 'mock',
        send: (): Promise<AdapterResponse> => {
          controller.abort('stop');
          return Promise.reject(abortError);
        },
      };
      const client = new HTTPClient({ adapter });
      const builder = client
        .get('https://example.com/x')
        .signal(controller.signal);
      const response = await builder.send();

      // Metadata is supplementary. A getter failure must not replace the
      // already-settled cancellation with request_setup_error.
      expect(response.isCanceled).toBe(true);
      expect(builder.error?.code).toBe('canceled');
      expect(builder.error?.cancelReason).toBe('stop');
    }
  });

  test('throwing getters inside stream header metadata are treated as absent', async () => {
    const hostileHeaders = {};
    Object.defineProperty(hostileHeaders, 'set-cookie', {
      enumerable: true,
      get(): never {
        throw new Error('hostile header getter');
      },
    });

    const tagged = Object.assign(new Error('body aborted'), {
      name: 'AbortError',
      [RESPONSE_STREAM_ABORT_FLAG]: true,
      [STREAM_ABORT_STATUS_KEY]: 503,
      [STREAM_ABORT_HEADERS_KEY]: hostileHeaders,
    });
    const client = new HTTPClient({
      adapter: makeThrowingAdapter(tagged),
      baseURL: 'http://api.test',
      cookieJar: new CookieJar(),
    });
    const builder = client.get('/x');
    const response = await builder.send();

    // The marker still identifies a post-header abort, but unreadable evidence
    // cannot supply a trustworthy status/header pair.
    expect(response.isStreamError).toBe(true);
    expect(response.status).toBe(0);
    expect(builder.error?.code).toBe('stream_response_error');
  });

  test('a marker set to true is trusted, keeping the real status and its cookies', async () => {
    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter: makeThrowingAdapter(
        Object.assign(new Error('boom'), {
          [RESPONSE_STREAM_ABORT_FLAG]: true,
          ...staleMetadata,
        }),
      ),
      baseURL: 'http://api.test',
      cookieJar: jar,
    });

    const response = await client.get('/x').send();

    expect(response.isStreamError).toBe(true);
    expect(response.status).toBe(503);
    expect(jar.getCookieHeaderString('http://api.test/next')).toBe('stale=1');
  });

  test('a tagged non-Error still routes, and its cause is normalized', async () => {
    const jar = new CookieJar();
    const client = new HTTPClient({
      // Nothing obliges an adapter to reject with an Error, and the marker is
      // readable on any object — so the branch has to survive one that is not.
      adapter: makeThrowingAdapter({
        [RESPONSE_STREAM_ABORT_FLAG]: true,
        ...staleMetadata,
      }),
      baseURL: 'http://api.test',
      cookieJar: jar,
    });

    const builder = client.get('/x');
    const response = await builder.send();

    expect(response.isStreamError).toBe(true);
    expect(response.status).toBe(503);
    expect(jar.getCookieHeaderString('http://api.test/next')).toBe('stale=1');

    // The cause slots are typed `Error`, so the raw value must not reach them.
    expect(builder.error?.code).toBe('stream_response_error');
    expect(builder.error?.cause).toBeInstanceOf(Error);
  });

  test('the XHR browser-timeout marker turns a bare AbortError into a timeout', async () => {
    const client = new HTTPClient({
      // What XHRAdapter throws when the browser fires its own hard timeout: an
      // AbortError, indistinguishable from a cancel without the marker.
      adapter: makeThrowingAdapter(
        Object.assign(new Error('Request aborted'), {
          name: 'AbortError',
          [XHR_BROWSER_TIMEOUT_FLAG]: true,
        }),
      ),
      baseURL: 'http://api.test',
      timeout: 0,
    });

    const response = await client.get('/x').send();

    expect(response.isTimeout).toBe(true);
    expect(response.isCanceled).toBe(false);
  });

  test('a redirect-phase interceptor that upgrades a downgraded hop to https keeps the credential it added; one that moves it to another host does not', async () => {
    const sent: Array<{ url: string; authorization: unknown }> = [];
    const adapter: HTTPAdapter = {
      getType: () => 'mock' as const,
      send: (request): Promise<AdapterResponse> => {
        sent.push({
          url: request.requestURL,
          authorization: request.headers.authorization,
        });
        return Promise.resolve<AdapterResponse>(
          new URL(request.requestURL).pathname === '/start'
            ? {
                status: 302,
                headers: { location: 'http://a.test/next' },
                body: null,
              }
            : { status: 200, headers: {}, body: null },
        );
      },
    };

    for (const [rewrite, expected] of [
      [(url: string) => url, 'Bearer for-target'],
      [(url: string) => url.replace(/^http:/, 'https:'), 'Bearer for-target'],
      // The host with a trailing dot is another name, which DNS search suffixes or a
      // virtual host can route elsewhere: no exception.
      [
        (url: string) => url.replace('http://a.test/', 'https://a.test./'),
        undefined,
      ],
      [(url: string) => url.replace('a.test', 'b.test'), undefined],
    ] as const) {
      sent.length = 0;
      const client = new HTTPClient({
        adapter,
        baseURL: 'https://a.test',
        followRedirects: true,
      });
      client.addRequestInterceptor(
        (request) => ({
          ...request,
          requestURL: rewrite(request.requestURL),
          headers: { ...request.headers, authorization: 'Bearer for-target' },
        }),
        { phases: ['redirect'] },
      );
      await client.get('/start').send();

      expect(sent[1]?.authorization).toBe(expected);
    }
    expect(sent[1]?.url).toBe('http://b.test/next');
  });

  test.each([
    // The same port, however each URL writes it.
    ['http://a.test:443/next', 'https://a.test/next', 'Bearer for-target'],
    ['http://a.test/next', 'https://a.test:80/next', 'Bearer for-target'],
    [
      'http://a.test:8080/next',
      'https://a.test:8080/next',
      'Bearer for-target',
    ],
    // A trailing dot on either host makes it another name: no exception.
    ['http://a.test./next', 'https://a.test/next', undefined],
    ['http://a.test/next', 'https://a.test./next', undefined],
    // Another port is another origin.
    ['http://a.test:8080/next', 'https://a.test:8443/next', undefined],
    ['http://a.test/next', 'https://a.test:8443/next', undefined],
    ['http://a.test:443/next', 'https://a.test:8443/next', undefined],
  ] as const)(
    'a redirect-phase https upgrade of %s to %s keeps the credential it added only on the same port',
    async (location, upgraded, expected) => {
      const sent: Array<{ url: string; authorization: unknown }> = [];
      const adapter: HTTPAdapter = {
        getType: () => 'mock' as const,
        send: (request): Promise<AdapterResponse> => {
          sent.push({
            url: request.requestURL,
            authorization: request.headers.authorization,
          });
          return Promise.resolve<AdapterResponse>(
            new URL(request.requestURL).pathname === '/start'
              ? { status: 302, headers: { location }, body: null }
              : { status: 200, headers: {}, body: null },
          );
        },
      };
      const client = new HTTPClient({
        adapter,
        baseURL: 'https://a.test',
        followRedirects: true,
      });
      client.addRequestInterceptor(
        (request) => ({
          ...request,
          requestURL: upgraded,
          headers: { ...request.headers, authorization: 'Bearer for-target' },
        }),
        { phases: ['redirect'] },
      );

      await client.get('/start').send();

      expect(sent).toHaveLength(2);
      expect(sent[1]?.authorization).toBe(expected);
    },
  );

  test("a header an adapter reports it added is not carried to the next same-origin hop as the caller's", async () => {
    const sent: Array<Record<string, string | string[]>> = [];
    const adapter: HTTPAdapter = {
      getType: () => 'mock' as const,
      send: (request): Promise<AdapterResponse> => {
        sent.push({ ...request.headers });
        const isStart = new URL(request.requestURL).pathname === '/start';
        return Promise.resolve<AdapterResponse>({
          status: isStart ? 307 : 200,
          headers: isStart ? { location: '/next' } : {},
          body: null,
          // A signing adapter's own header, reported for the observers.
          effectiveRequestHeaders: {
            ...request.headers,
            'x-amz-date': isStart ? 'first' : 'second',
          },
        });
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://a.test',
      followRedirects: true,
    });
    await client.get('/start').headers({ 'x-caller': 'kept' }).send();

    expect(sent[1]?.['x-caller']).toBe('kept');
    expect(sent[1]?.['x-amz-date']).toBeUndefined();
  });

  test('a plain rejection after the stream factory opened a sink is not retried', async () => {
    let sends = 0;
    let factoryCalls = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: async (request): Promise<AdapterResponse> => {
        sends++;
        // The sink is opened, then the transfer fails with an ordinary error.
        await request.streamResponse?.(
          {
            status: 200,
            headers: {},
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        throw new Error('socket hang up');
      },
    };
    const builder = new HTTPClient({ adapter, baseURL: 'https://a.test' })
      .get('/file')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 })
      .streamResponse((): WritableLike => {
        factoryCalls++;
        return {
          write: (_chunk, callback) => {
            callback?.(null);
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
      });
    const ends: Array<{ willRetry: boolean; reason: unknown }> = [];
    builder.onAttemptEnd((event) => {
      ends.push({
        willRetry: event.willRetry,
        reason: event.retrySuppressedReason,
      });
    });
    const response = await builder.send();

    expect(sends).toBe(1);
    expect(factoryCalls).toBe(1);
    // The cut stream it left, as for an attempt given up on - not a network failure a
    // caller would retry on.
    expect(builder.error?.code).toBe('stream_response_error');
    expect(response.isStreamError).toBe(true);
    expect(response.isNetworkError).toBe(false);
    expect(ends).toEqual([{ willRetry: false, reason: undefined }]);
  });

  test('a plain rejection once the stream factory was called is not retried, whatever it answered', async () => {
    for (const decline of ['sync', 'async'] as const) {
      let sends = 0;
      const adapter: HTTPAdapter = {
        getType: () => 'node' as const,
        send: async (request): Promise<AdapterResponse> => {
          sends++;
          if (sends === 1) {
            // The factory declines, then the transfer fails with an ordinary error.
            await request.streamResponse?.(
              {
                status: 200,
                headers: {},
                url: request.requestURL,
                attempt: 1,
                requestID: '',
              },
              { signal: new AbortController().signal },
            );
            throw new Error('socket hang up');
          }
          return { status: 200, headers: {}, body: null };
        },
      };
      const response = await new HTTPClient({
        adapter,
        baseURL: 'https://a.test',
      })
        .get('/file')
        .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 0 })
        .streamResponse(() =>
          decline === 'sync'
            ? { cancel: true }
            : Promise.resolve({ cancel: true as const }),
        )
        .send();

      // The adapter follows the answer: the client does not, so it opens no second
      // sink on the chance the first was never opened.
      expect(sends).toBe(1);
      expect(response.isStreamError).toBe(true);
    }
  });

  test('a sink whose cancel getter answers true on a later read is still a stream started, not retried', async () => {
    let sends = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: async (request): Promise<AdapterResponse> => {
        sends++;
        await request.streamResponse?.(
          {
            status: 200,
            headers: {},
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        throw new Error('socket hang up');
      },
    };
    let cancelReads = 0;
    await new HTTPClient({ adapter, baseURL: 'https://a.test' })
      .get('/file')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 })
      .streamResponse(
        (): WritableLike =>
          ({
            get cancel() {
              return ++cancelReads > 1;
            },
            write: (
              _chunk: unknown,
              callback?: (error?: Error | null) => void,
            ) => {
              callback?.(null);
              return true;
            },
            end: (callback?: () => void) => {
              callback?.();
            },
            on() {
              return this;
            },
            once() {
              return this;
            },
            destroy: () => {},
          }) as unknown as WritableLike,
      )
      .send();

    expect(sends).toBe(1);
    expect(cancelReads).toBe(0);
  });

  test("a custom adapter's AbortError once the stream factory was called is a decline, not retried", async () => {
    let sends = 0;
    let factoryCalls = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: async (request): Promise<AdapterResponse> => {
        sends++;
        await request.streamResponse?.(
          {
            status: 200,
            headers: {},
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        // A pipe the adapter stopped with a controller of its own.
        throw Object.assign(new Error('pipe stopped'), { name: 'AbortError' });
      },
    };
    const builder = new HTTPClient({ adapter, baseURL: 'https://a.test' })
      .get('/file')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 0 })
      .streamResponse((): WritableLike => {
        factoryCalls++;
        return makeQuietSink();
      });
    const response = await builder.send();

    // An AbortError is how an adapter reports the factory's decline.
    expect(sends).toBe(1);
    expect(factoryCalls).toBe(1);
    expect(response.isCanceled).toBe(true);
    expect(builder.error?.code).toBe('canceled');
  });

  test('a sink whose cancel getter answers true is a stream started on an abandoned attempt too, its getter not run', async () => {
    let factoryCalls = 0;
    let cancelReads = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      // Calls the factory, then ignores its abort and never settles.
      send: (request): Promise<AdapterResponse> => {
        void request.streamResponse?.(
          {
            status: 200,
            headers: {},
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        return new Promise(() => {});
      },
    };
    const builder = new HTTPClient({ adapter, baseURL: 'https://a.test' })
      .get('/file')
      .timeout(50)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 0 })
      .streamResponse((): WritableLike => {
        factoryCalls++;
        return Object.defineProperty(makeQuietSink(), 'cancel', {
          get() {
            cancelReads++;
            return true;
          },
        });
      });
    const response = await builder.send();

    expect(factoryCalls).toBe(1);
    expect(cancelReads).toBe(0);
    expect(response.isStreamError).toBe(true);
  });

  test('a factory decline the adapter reports after the timer fired is that cancel, not a timeout retried', async () => {
    let sends = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: async (request): Promise<AdapterResponse> => {
        sends++;
        await request.streamResponse?.(
          {
            status: 200,
            headers: {},
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        // Reported late, after the attempt's timer fired.
        await new Promise((resolve) => setTimeout(resolve, 40));
        throw Object.assign(
          new Error('Request canceled by streamResponse factory'),
          {
            name: 'AbortError',
            [STREAM_FACTORY_CANCEL_KEY]: 'nope',
          },
        );
      },
    };
    const builder = new HTTPClient({ adapter, baseURL: 'https://a.test' })
      .get('/file')
      .timeout(10)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 })
      .streamResponse(() => null);
    const response = await builder.send();

    expect(sends).toBe(1);
    expect(response.isCanceled).toBe(true);
    expect(response.isTimeout).toBe(false);
    expect(builder.error?.cancelReason).toBe('nope');
  });

  test('the cut stream an unflagged rejection after a sink ends as reports the headers the adapter recorded sending', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: async (request): Promise<AdapterResponse> => {
        await request.streamResponse?.(
          {
            status: 200,
            headers: {},
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        throw Object.assign(new Error('socket hang up'), {
          [EFFECTIVE_REQUEST_HEADERS_KEY]: { 'x-sent': 'yes' },
        });
      },
    };
    const seen: Array<Record<string, string | string[]>> = [];
    const client = new HTTPClient({ adapter, baseURL: 'https://a.test' });
    client.addErrorObserver((_error, request) => {
      seen.push(request.headers);
    });
    const response = await client
      .get('/file')
      .streamResponse((): WritableLike => makeQuietSink())
      .send();

    expect(response.isStreamError).toBe(true);
    expect(seen[0]?.['x-sent']).toBe('yes');
  });

  test("the cut stream an unflagged rejection after a sink ends as keeps the announced answer's headers and stores its cookie", async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: async (request): Promise<AdapterResponse> => {
        await request.streamResponse?.(
          {
            status: 200,
            headers: { 'Set-Cookie': ['session=abc; Path=/'], etag: '"v1"' },
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        throw new Error('socket hang up');
      },
    };
    const cookieJar = new CookieJar();
    const response = await new HTTPClient({
      adapter,
      baseURL: 'https://a.test',
      cookieJar,
    })
      .get('/file')
      .streamResponse((): WritableLike => makeQuietSink())
      .send();

    expect(response.isStreamError).toBe(true);
    expect(response.headers.etag).toBe('"v1"');
    expect(cookieJar.getCookieHeaderString('https://a.test/')).toBe(
      'session=abc',
    );
  });

  test('a malformed answer after a sink still stores the cookie the factory was announced', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: async (request): Promise<AdapterResponse> => {
        await request.streamResponse?.(
          {
            status: 200,
            headers: { 'set-cookie': 's=1; Path=/' },
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        // A status no answer has, refused before the jar is reached.
        return { status: 1000, headers: {}, body: null, isStreamed: true };
      },
    };
    const cookieJar = new CookieJar();
    const builder = new HTTPClient({
      adapter,
      baseURL: 'https://a.test',
      cookieJar,
    })
      .get('/file')
      .streamResponse((): WritableLike => makeQuietSink());
    await builder.send();

    expect(builder.error?.code).toBe('adapter_error');
    expect(cookieJar.getCookieHeaderString('https://a.test/')).toBe('s=1');
  });

  test('a late status-0 transport failure that flags a redirect, after a sink, stores neither its cookie nor the one the factory was announced', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: async (request): Promise<AdapterResponse> => {
        await request.streamResponse?.(
          {
            status: 200,
            headers: { 'set-cookie': 'announced=1; Path=/' },
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        // Answered after the attempt's timer, within the grace it waits for an answer.
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          status: 0,
          wasRedirectDetected: true,
          isTransportError: true,
          headers: { 'set-cookie': 'target=1; Path=/' },
          body: null,
        };
      },
    };
    const cookieJar = new CookieJar();
    const builder = new HTTPClient({
      adapter,
      baseURL: 'https://a.test',
      cookieJar,
      timeout: 20,
    })
      .get('/file')
      .streamResponse((): WritableLike => makeQuietSink());
    const response = await builder.send();

    expect(response.isTimeout).toBe(true);
    expect(cookieJar.getCookieHeaderString('https://a.test/')).toBe('');
  });

  test('a status-0 answer flagging a redirect whose headers cannot be read, after a sink, stores no cookie the factory was announced', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: async (request): Promise<AdapterResponse> => {
        await request.streamResponse?.(
          {
            status: 200,
            headers: { 'set-cookie': 'announced=1; Path=/' },
            url: request.requestURL,
            attempt: 1,
            requestID: '',
          },
          { signal: new AbortController().signal },
        );
        return {
          status: 0,
          wasRedirectDetected: true,
          // Refused when it is normalized, after the status and redirect flag are read.
          headers: new Map() as unknown as Record<string, string>,
          body: null,
        };
      },
    };
    const cookieJar = new CookieJar();
    const builder = new HTTPClient({
      adapter,
      baseURL: 'https://a.test',
      cookieJar,
    })
      .get('/file')
      .streamResponse((): WritableLike => makeQuietSink());
    await builder.send();

    expect(builder.error?.code).toBe('adapter_error');
    expect(cookieJar.getCookieHeaderString('https://a.test/')).toBe('');
  });

  test('a status-0 answer flagging a redirect whose headers getter throws a tagged stream abort stores none of its cookies', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 0,
          wasRedirectDetected: true,
          get headers(): Record<string, string> {
            throw markResponseStreamAbort(new Error('cut'), 200, {
              'set-cookie': 'tagged=1; Path=/',
            });
          },
          body: null,
        }),
    };
    const cookieJar = new CookieJar();
    const builder = new HTTPClient({
      adapter,
      baseURL: 'https://a.test',
      cookieJar,
    }).get('/file');
    const response = await builder.send();

    expect(builder.error?.code).toBe('stream_response_error');
    expect(cookieJar.getCookieHeaderString('https://a.test/')).toBe('');
    // Reported as the answer read, not as the tag's.
    expect(response.status).toBe(0);
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.headers).toEqual({});
  });

  test('a status-0 answer flagging a redirect whose headers getter cancels and throws a tagged stream abort reports that answer', async () => {
    const control: { cancel?: () => void } = {};
    const adapter: HTTPAdapter = {
      getType: () => 'node' as const,
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 0,
          wasRedirectDetected: true,
          get headers(): Record<string, string> {
            control.cancel?.();
            throw markResponseStreamAbort(
              Object.assign(new Error('cut'), { name: 'AbortError' }),
              200,
              {},
            );
          },
          body: null,
        }),
    };
    const attemptEnds: number[] = [];
    const builder = new HTTPClient({ adapter, baseURL: 'https://a.test' })
      .get('/file')
      .onAttemptEnd((event) => attemptEnds.push(event.status));
    control.cancel = () => builder.cancel('stop');
    const response = await builder.send();

    expect(response.isCanceled).toBe(true);
    expect(attemptEnds).toEqual([0]);
    expect(response.status).toBe(0);
    expect(response.wasRedirectDetected).toBe(true);
  });

  test('an XHR browser timeout over an answer is a timeout, whatever the cookie jar throws on it', async () => {
    class ThrowingJar extends CookieJar {
      public override processResponseHeaders(): void {
        throw new TypeError('jar broke');
      }
    }

    for (const cookieJar of [undefined, new ThrowingJar()]) {
      // What XHRAdapter throws when the runtime's XHR times out after headers arrived.
      const error = Object.assign(
        markResponseStreamAbort(
          Object.assign(new Error('Request aborted'), { name: 'AbortError' }),
          200,
          { 'content-type': 'text/plain' },
        ),
        { [XHR_BROWSER_TIMEOUT_FLAG]: true },
      );
      // An XHR adapter, in a runtime that has one (restored after each test).
      (globalThis as Record<string, unknown>).XMLHttpRequest = class {};
      const builder = new HTTPClient({
        adapter: {
          getType: () => 'xhr' as const,
          send: (): Promise<AdapterResponse> =>
            Promise.resolve().then(() => {
              throw error;
            }),
        },
        baseURL: 'http://api.test',
        ...(cookieJar ? { cookieJar } : {}),
      }).get('/x');
      const response = await builder.send();

      expect(response.isTimeout).toBe(true);
      expect(builder.error?.code).toBe('stream_response_error');
    }
  });

  test("an XHR browser-timeout marker set to false is no timeout: the adapter's own AbortError is its failure", async () => {
    const client = new HTTPClient({
      adapter: makeThrowingAdapter(
        Object.assign(new Error('Request aborted'), {
          name: 'AbortError',
          [XHR_BROWSER_TIMEOUT_FLAG]: false,
        }),
      ),
      baseURL: 'http://api.test',
      timeout: 0,
    });

    const builder = client.get('/x');
    const response = await builder.send();

    // No cancel was made and no factory declined, so it is not a cancel either.
    expect(response.isCanceled).toBe(false);
    expect(response.isTimeout).toBe(false);
    expect(builder.error?.code).toBe('adapter_error');
  });

  test('throwing callback marker getters stay on the normalized error path', async () => {
    const hostileNonRetryable = new Error('adapter failed');
    Object.defineProperty(
      hostileNonRetryable,
      NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG,
      {
        get(): never {
          throw new Error('hostile non-retryable marker');
        },
      },
    );

    const ordinaryBuilder = new HTTPClient({
      adapter: makeThrowingAdapter(hostileNonRetryable),
    }).get('https://example.com/x');
    await ordinaryBuilder.send();

    expect(ordinaryBuilder.error?.code).toBe('adapter_error');
    expect(ordinaryBuilder.error?.cause).toBe(hostileNonRetryable);

    const hostileFactoryMarker = Object.assign(new Error('callback failed'), {
      [NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG]: true,
    });
    Object.defineProperty(hostileFactoryMarker, STREAM_FACTORY_ERROR_FLAG, {
      get(): never {
        throw new Error('hostile stream-factory marker');
      },
    });

    const callbackBuilder = new HTTPClient({
      adapter: makeThrowingAdapter(hostileFactoryMarker),
    }).get('https://example.com/x');
    await callbackBuilder.send();

    expect(callbackBuilder.error?.code).toBe('interceptor_error');
    expect(callbackBuilder.error?.cause).toBe(hostileFactoryMarker);
  });

  test('a throwing stream-cancel reason getter does not escape AbortError handling', async () => {
    const abortError = Object.assign(new Error('factory canceled'), {
      name: 'AbortError',
    });
    Object.defineProperty(abortError, STREAM_FACTORY_CANCEL_KEY, {
      get(): never {
        throw new Error('hostile cancel-reason getter');
      },
    });

    const client = new HTTPClient({
      adapter: makeThrowingAdapter(abortError),
      timeout: 0,
    });
    const builder = client.get('https://example.com/x');
    const response = await builder.send();

    // The tag cannot be read, so nothing shows a factory declined: the adapter's own
    // AbortError, its failure - and the getter's throw does not escape.
    expect(response.isCanceled).toBe(false);
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.cause).toBe(abortError);
  });
});

describe("HTTPClient — adapter tags on the caller's own abort reason", () => {
  // An adapter that rejects with its signal's reason, as `fetch` does: the client is
  // handed the caller's own abort reason, and a tag on it - a tagged error from an
  // earlier request, passed to `abort()` - is nothing this attempt's adapter said.
  const reasonRejectingAdapter: HTTPAdapter = {
    getType: () => 'mock' as const,
    send: (request: AdapterRequest): Promise<AdapterResponse> =>
      new Promise((_resolve, reject) => {
        const signal = request.signal as AbortSignal;
        signal.addEventListener(
          'abort',
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          () => reject(signal.reason),
          { once: true },
        );
      }),
  };
  const answerOfAnotherRequest = {
    [STREAM_ABORT_STATUS_KEY]: 200,
    [STREAM_ABORT_HEADERS_KEY]: { 'set-cookie': ['sid=site-a; Path=/'] },
    [EFFECTIVE_REQUEST_HEADERS_KEY]: { 'x-site': 'a' },
  };

  test.each([
    ['a stream abort', { [RESPONSE_STREAM_ABORT_FLAG]: true }],
    ['a stream factory failure', { [STREAM_FACTORY_ERROR_FLAG]: true }],
    ['a stream factory decline', { [STREAM_FACTORY_CANCEL_KEY]: 'declined' }],
  ])(
    "an abort mid-flight with a reason tagged as %s stores none of that answer's cookies",
    async (_label, tag) => {
      for (const name of ['Error', 'AbortError']) {
        const reason = Object.assign(new Error('earlier request'), {
          name,
          ...tag,
          ...answerOfAnotherRequest,
        });
        const jar = new CookieJar();
        const client = new HTTPClient({
          adapter: reasonRejectingAdapter,
          baseURL: 'https://site-b.test',
          cookieJar: jar,
        });
        const controller = new AbortController();
        const builder = client.get('/x').signal(controller.signal);
        const promise = builder.send();
        await Promise.resolve();
        controller.abort(reason);
        const response = await promise;

        expect(response.isCanceled).toBe(true);
        expect(response.isStreamError).toBe(false);
        expect(builder.error?.cancelReason).toBeUndefined();
        expect(builder.error?.code).toBe('canceled');
        expect(jar.getAllCookies()).toEqual([]);
      }
    },
  );

  test("an upload outcome tagged on the abort reason is not this attempt's", async () => {
    const reason = Object.assign(new Error('earlier request'), {
      [REQUEST_BODY_SETTLED_KEY]: Promise.resolve(new Error('earlier upload')),
    });
    const client = new HTTPClient({
      adapter: reasonRejectingAdapter,
      baseURL: 'https://site-b.test',
    });
    const controller = new AbortController();
    const promise = client.get('/x').signal(controller.signal).send();
    await Promise.resolve();
    controller.abort(reason);
    const response = await promise;

    expect(response.isCanceled).toBe(true);
    expect(await response.requestBodySettled).toBeUndefined();
  });

  test('an attempt given up on, aborted with a tagged reason, stores none of its cookies', async () => {
    // An adapter that never settles: the attempt ends past the abort grace, throwing the
    // caller's reason itself.
    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (): Promise<AdapterResponse> => new Promise(() => {}),
      },
      baseURL: 'https://site-b.test',
      cookieJar: jar,
    });
    const controller = new AbortController();
    const promise = client.get('/x').signal(controller.signal).send();
    await Promise.resolve();
    controller.abort(
      Object.assign(new Error('earlier request'), {
        [RESPONSE_STREAM_ABORT_FLAG]: true,
        ...answerOfAnotherRequest,
      }),
    );
    const response = await promise;

    expect(response.isCanceled).toBe(true);
    expect(response.isStreamError).toBe(false);
    expect(jar.getAllCookies()).toEqual([]);
  });
});

describe('HTTPClient — adapter tags are taken off the error once read', () => {
  test("a stream abort's error replayed as another request's rejection is no answer of that request's", async () => {
    // A wrapping adapter that replays the last failure - a circuit breaker, a dedupe -
    // hands B the error A failed with, which A's caller sees as `error.cause`.
    const jar = new CookieJar();
    let lastFailure: unknown;
    const adapter: HTTPAdapter = {
      getType: () => 'mock' as const,
      send: (request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve().then(() => {
          if (request.requestURL.startsWith('https://a.example/')) {
            lastFailure = markResponseStreamAbort(new Error('boom'), 200, {
              'set-cookie': ['sid=from-a; Path=/'],
            });
          }
          throw lastFailure;
        }),
    };
    const client = new HTTPClient({ adapter, cookieJar: jar });

    const builderA = client.get('https://a.example/x');
    const responseA = await builderA.send();
    expect(responseA.isStreamError).toBe(true);
    expect(jar.getCookiesFor('https://a.example/')).toHaveLength(1);
    expect(
      Object.hasOwn(
        builderA.error?.cause as object,
        RESPONSE_STREAM_ABORT_FLAG,
      ),
    ).toBe(false);
    expect(
      Object.getOwnPropertySymbols(builderA.error?.cause as object),
    ).toEqual([]);

    const responseB = await client.get('https://b.example/y').send();
    expect(responseB.isStreamError).toBe(false);
    expect(responseB.status).toBe(0);
    expect(jar.getCookiesFor('https://b.example/')).toEqual([]);
  });

  test('a non-retryable refusal handed back for the next request is still not retried', async () => {
    // A wrapping adapter that caches a permanent refusal and rethrows it. Flagged as a
    // configurable tag, so the client could take it off if it took the flags too.
    const refusal = new Error('bad config');
    defineHiddenTags(refusal, {
      [NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]: true,
    });
    let calls = 0;
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (): Promise<AdapterResponse> => {
          calls++;
          return Promise.reject(refusal);
        },
      },
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
    });

    for (const path of ['/first', '/second']) {
      calls = 0;
      const builder = client.get(`https://a.test${path}`);
      await builder.send();

      expect([path, builder.error?.code, calls]).toEqual([
        path,
        'adapter_error',
        1,
      ]);
    }
  });

  test("a frozen stream abort's error replayed for another request is no answer of that request's", async () => {
    const jar = new CookieJar();
    let lastFailure: unknown;
    const adapter: HTTPAdapter = {
      getType: () => 'mock' as const,
      send: (request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve().then(() => {
          if (request.requestURL.startsWith('https://a.example/')) {
            lastFailure = Object.freeze(
              markResponseStreamAbort(new Error('boom'), 200, {
                'set-cookie': ['sid=from-a; Path=/'],
              }),
            );
          }
          throw lastFailure;
        }),
    };
    const client = new HTTPClient({ adapter, cookieJar: jar });

    const responseA = await client.get('https://a.example/x').send();
    expect(responseA.isStreamError).toBe(true);
    expect(jar.getCookiesFor('https://a.example/')).toHaveLength(1);

    const responseB = await client.get('https://b.example/y').send();
    expect(responseB.isStreamError).toBe(false);
    expect(responseB.status).toBe(0);
    expect(jar.getCookiesFor('https://b.example/')).toEqual([]);
  });

  test("a late rejection with the caller's abort reason leaves that reason as it is", async () => {
    // An adapter that ignores its signal past the abort grace, then rejects with the
    // signal's reason: the caller's own object, read and changed by nothing.
    let reads = 0;
    const reason = new Error('caller reason');
    Object.defineProperty(reason, REQUEST_BODY_SETTLED_KEY, {
      configurable: true,
      get: () => {
        reads++;
        return undefined;
      },
    });
    let rejectedLate!: () => void;
    const lateRejection = new Promise<void>((resolve) => {
      rejectedLate = resolve;
    });
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (request: AdapterRequest): Promise<AdapterResponse> =>
          new Promise((_resolve, reject) => {
            const signal = request.signal as AbortSignal;
            signal.addEventListener(
              'abort',
              () => {
                setTimeout(() => {
                  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
                  reject(signal.reason);
                  setTimeout(rejectedLate, 0);
                }, 1200);
              },
              { once: true },
            );
          }),
      },
    });
    const controller = new AbortController();
    const promise = client
      .get('https://a.test/x')
      .signal(controller.signal)
      .send();
    await Promise.resolve();
    controller.abort(reason);

    expect((await promise).isCanceled).toBe(true);
    await lateRejection;
    expect(reads).toBe(0);
    expect(Object.hasOwn(reason, REQUEST_BODY_SETTLED_KEY)).toBe(true);
  });

  test('an upload tagged afresh on an error whose tags cannot be taken off is read', async () => {
    // As NodeAdapter re-tags a caller's error with each request's upload: the error
    // refuses every delete, so the first upload stays on it, and only the fresh one is
    // this request's.
    const shared = new Proxy(new Error('shared'), {
      deleteProperty: () => false,
    });
    let upload = 0;
    let isFreshTag = true;
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (): Promise<AdapterResponse> =>
          Promise.resolve().then(() => {
            upload++;
            if (isFreshTag) {
              Object.defineProperty(shared, REQUEST_BODY_SETTLED_KEY, {
                value: Promise.resolve(new Error(`upload ${upload}`)),
                configurable: true,
              });
            }
            throw shared;
          }),
      },
    });

    for (const expected of ['upload 1', 'upload 2']) {
      const response = await client.post('https://a.test/x').json({}).send();
      expect((await response.requestBodySettled)?.message).toBe(expected);
    }

    // The same value seen again, not set afresh: an earlier request's, not this one's.
    isFreshTag = false;
    const stale = await client.post('https://a.test/x').json({}).send();
    expect(await stale.requestBodySettled).toBeUndefined();
  });

  test('a stream abort tagged afresh, a value repeated, is read whole', async () => {
    // An error that refuses every delete, tagged again for each request with the same
    // status and flag beside new headers: all of them are the new request's.
    const shared = new Proxy(new Error('cut'), { deleteProperty: () => false });
    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (request: AdapterRequest): Promise<AdapterResponse> =>
          Promise.resolve().then(() => {
            const host = new URL(request.requestURL).hostname;
            defineHiddenTags(shared, {
              [RESPONSE_STREAM_ABORT_FLAG]: true,
              [STREAM_ABORT_STATUS_KEY]: 200,
              [STREAM_ABORT_HEADERS_KEY]: {
                'set-cookie': [`sid=${host}; Path=/`],
              },
            });
            throw shared;
          }),
      },
      cookieJar: jar,
    });

    for (const host of ['a.test', 'b.test']) {
      const response = await client.get(`https://${host}/x`).send();

      expect([host, response.status, response.isStreamError]).toEqual([
        host,
        200,
        true,
      ]);
      expect(jar.getCookieFor('sid', `https://${host}/`)?.value).toBe(host);
    }
  });

  test("an upload tagged afresh does not make an earlier attempt's answer this one's", async () => {
    // An error that refuses every delete: the first request leaves a stream abort's tags
    // on it, and the second tags only its own upload, as NodeAdapter tags a caller's
    // error.
    const shared = new Proxy(new Error('shared'), {
      deleteProperty: () => false,
    });
    let call = 0;
    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (): Promise<AdapterResponse> =>
          Promise.resolve().then(() => {
            call++;
            defineHiddenTags(shared, {
              [REQUEST_BODY_SETTLED_KEY]: Promise.resolve(
                new Error(`upload ${call}`),
              ),
              ...(call === 1
                ? {
                    [RESPONSE_STREAM_ABORT_FLAG]: true,
                    [STREAM_ABORT_STATUS_KEY]: 200,
                    [STREAM_ABORT_HEADERS_KEY]: {
                      'set-cookie': ['sid=a; Path=/'],
                    },
                  }
                : {}),
            });
            throw shared;
          }),
      },
      cookieJar: jar,
    });

    const first = await client.post('https://a.test/x').json({}).send();
    expect(first.isStreamError).toBe(true);

    const second = await client.post('https://b.test/x').json({}).send();
    expect(second.isStreamError).toBe(false);
    expect(second.status).toBe(0);
    expect((await second.requestBodySettled)?.message).toBe('upload 2');
    expect(jar.getCookiesFor('https://b.test/')).toEqual([]);
  });

  test("sent headers tagged afresh do not make an earlier attempt's answer this one's", async () => {
    const shared = new Proxy(new Error('shared'), {
      deleteProperty: () => false,
    });
    let call = 0;
    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (): Promise<AdapterResponse> =>
          Promise.resolve().then(() => {
            call++;
            defineHiddenTags(shared, {
              [EFFECTIVE_REQUEST_HEADERS_KEY]: { 'x-call': String(call) },
              ...(call === 1
                ? {
                    [RESPONSE_STREAM_ABORT_FLAG]: true,
                    [STREAM_ABORT_STATUS_KEY]: 200,
                    [STREAM_ABORT_HEADERS_KEY]: {
                      'set-cookie': ['sid=a; Path=/'],
                    },
                  }
                : {}),
            });
            throw shared;
          }),
      },
      cookieJar: jar,
    });

    expect((await client.get('https://a.test/x').send()).isStreamError).toBe(
      true,
    );

    const second = await client.get('https://b.test/x').send();
    expect(second.isStreamError).toBe(false);
    expect(second.status).toBe(0);
    expect(jar.getCookiesFor('https://b.test/')).toEqual([]);
  });

  test('tags an error inherits are not read as its own', async () => {
    // A wrapping adapter whose errors share one tagged prototype: the tags are no one
    // attempt's, and cannot be taken off the error either.
    const proto = Object.create(Error.prototype) as Error;
    defineHiddenTags(proto, {
      [RESPONSE_STREAM_ABORT_FLAG]: true,
      [STREAM_ABORT_STATUS_KEY]: 200,
      [STREAM_ABORT_HEADERS_KEY]: { 'set-cookie': ['sid=shared; Path=/'] },
    });
    const failure = Object.create(proto) as Error;
    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (): Promise<AdapterResponse> => Promise.reject(failure),
      },
      cookieJar: jar,
    });

    for (const host of ['a.test', 'b.test']) {
      const response = await client.get(`https://${host}/x`).send();

      expect([host, response.isStreamError]).toEqual([host, false]);
    }
    expect(jar.getAllCookies()).toEqual([]);
  });

  test("a stream factory's failure handed back for another request is still that failure", async () => {
    const callerError = new Error('sink refused');
    const carrier = new Error('sink refused', { cause: callerError });
    defineHiddenTags(carrier, {
      [NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG]: true,
      [STREAM_FACTORY_ERROR_FLAG]: true,
      [STREAM_ABORT_STATUS_KEY]: 200,
      [STREAM_ABORT_HEADERS_KEY]: { 'set-cookie': ['sid=a; Path=/'] },
    });
    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (): Promise<AdapterResponse> => Promise.reject(carrier),
      },
      cookieJar: jar,
    });

    for (const host of ['a.test', 'b.test']) {
      const builder = client.get(`https://${host}/x`);
      await builder.send();

      expect([host, builder.error?.code]).toEqual([host, 'stream_setup_error']);
      expect(builder.error?.cause).toBe(callerError);
    }
    expect(jar.getCookiesFor('https://b.test/')).toEqual([]);
  });

  test("a late rejection with the attempt timer's reason leaves that reason as it is", async () => {
    let reads = 0;
    let timerReason: unknown;
    let rejectedLate!: () => void;
    const lateRejection = new Promise<void>((resolve) => {
      rejectedLate = resolve;
    });
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (request: AdapterRequest): Promise<AdapterResponse> =>
          new Promise((_resolve, reject) => {
            const signal = request.signal as AbortSignal;
            signal.addEventListener(
              'abort',
              () => {
                timerReason = signal.reason;
                Object.defineProperty(timerReason, REQUEST_BODY_SETTLED_KEY, {
                  configurable: true,
                  get: () => {
                    reads++;
                    return undefined;
                  },
                });
                setTimeout(() => {
                  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
                  reject(timerReason);
                  setTimeout(rejectedLate, 0);
                }, 1200);
              },
              { once: true },
            );
          }),
      },
      timeout: 20,
    });

    expect((await client.get('https://a.test/x').send()).isTimeout).toBe(true);
    await lateRejection;
    expect(reads).toBe(0);
    expect(Object.hasOwn(timerReason as object, REQUEST_BODY_SETTLED_KEY)).toBe(
      true,
    );
  });

  test('an upload outcome tagged on a shared error is not reported for the next request', async () => {
    const shared = new Error('shared');
    let calls = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock' as const,
      send: (): Promise<AdapterResponse> =>
        Promise.resolve().then(() => {
          calls++;
          if (calls === 1) {
            Object.defineProperty(shared, REQUEST_BODY_SETTLED_KEY, {
              value: Promise.resolve(new Error('first upload')),
              configurable: true,
            });
          }
          throw shared;
        }),
    };
    const client = new HTTPClient({ adapter });

    const first = await client.post('https://a.test/x').json({ a: 1 }).send();
    expect((await first.requestBodySettled)?.message).toBe('first upload');

    const second = await client.get('https://a.test/y').send();
    expect(await second.requestBodySettled).toBeUndefined();
  });

  test("tags on the attempt timer's own reason are not read", async () => {
    // An adapter that tags the reason its signal aborted with and rejects with it: the
    // timer's, here, which carries nothing this attempt's adapter said.
    const jar = new CookieJar();
    const adapter: HTTPAdapter = {
      getType: () => 'mock' as const,
      send: (request: AdapterRequest): Promise<AdapterResponse> =>
        new Promise((_resolve, reject) => {
          const signal = request.signal as AbortSignal;
          signal.addEventListener(
            'abort',
            () => {
              const reason: unknown = signal.reason;
              Object.assign(reason as object, {
                [RESPONSE_STREAM_ABORT_FLAG]: true,
                [STREAM_ABORT_STATUS_KEY]: 200,
                [STREAM_ABORT_HEADERS_KEY]: { 'set-cookie': ['t=1; Path=/'] },
              });
              // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
              reject(reason);
            },
            { once: true },
          );
        }),
    };
    const client = new HTTPClient({ adapter, cookieJar: jar, timeout: 20 });

    const response = await client.get('https://a.test/x').send();

    expect(response.isTimeout).toBe(true);
    expect(response.isStreamError).toBe(false);
    expect(jar.getAllCookies()).toEqual([]);
  });
});

describe('HTTPClient — interceptor cancel reason', () => {
  test('interceptor returning { cancel: true } sets isCanceled with no cancelReason', async () => {
    const client = makeClient();
    client.addRequestInterceptor(() => ({ cancel: true as const }));

    const builder = client.get('/api/test');
    const res = await builder.send();

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBeUndefined();
  });

  test('interceptor returning null is treated as cancel with no reason', async () => {
    const client = makeClient();
    client.addRequestInterceptor(() => null);

    const builder = client.get('/api/test');
    const res = await builder.send();

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBeUndefined();
  });

  test('interceptor returning { cancel: true, reason } surfaces cancelReason on the error', async () => {
    const client = makeClient();
    client.addRequestInterceptor(() => ({
      cancel: true as const,
      reason: 'auth_missing',
    }));

    const builder = client.get('/api/test');
    const res = await builder.send();

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('auth_missing');
  });

  test('retry-phase interceptor cancel reason surfaces on the error', async () => {
    const client = makeClient({
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 0 },
    });
    client.addRequestInterceptor(
      () => ({ cancel: true as const, reason: 'no_more_retries' }),
      { phases: ['retry'] },
    );

    const builder = client.get('/api/error'); // 500 triggers retry
    const res = await builder.send();

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('no_more_retries');
  });
});

describe('HTTPClient — timeout', () => {
  test('an adapter that stops the abort event from propagating and never settles still ends the attempt as a timeout', async () => {
    const client = new HTTPClient({
      adapter: {
        getType: () => 'mock' as const,
        send: (request): Promise<AdapterResponse> => {
          request.signal?.addEventListener('abort', (event) => {
            event.stopImmediatePropagation();
          });
          return new Promise(() => {});
        },
      },
      baseURL: 'https://api.test',
    });

    const response = await client.get('/x').timeout(20).send();

    expect(response.isTimeout).toBe(true);
    expect(response.status).toBe(0);
  });

  test('isTimeout: true when request exceeds per-request timeout', async () => {
    const client = makeClient();
    const builder = client.get('/api/slow').timeout(100);
    const res = await builder.send(); // server delays 500ms
    expect(res.status).toBe(0);
    expect(res.isTimeout).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('timeout');
    // Timeouts must never produce a cancelReason
    expect(builder.error?.cancelReason).toBeUndefined();
  });

  test('timeout(0) disables the per-attempt timeout', async () => {
    const client = makeClient();
    const builder = client.get('/api/slow').timeout(0);
    const res = await builder.send();

    expect(res.status).toBe(200);
    expect(res.isTimeout).toBe(false);
    expect(res.isFailed).toBe(false);
    expect(builder.error).toBeNull();
  });

  test('per-attempt timeout is retried when retry policy has budget', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount < 3) {
          return new Promise((_resolve, reject) => {
            const onAbort = () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            };

            if (request.signal?.aborted) {
              onAbort();
              return;
            }

            request.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const attemptEnds: number[] = [];

    const res = await client
      .get('https://example.com/flaky-timeout')
      .timeout(50)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 0 })
      .onAttemptEnd((e) => attemptEnds.push(e.status))
      .send<{ ok: boolean }>();

    expect(callCount).toBe(3);
    expect(attemptEnds).toEqual([0, 0, 200]);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.isTimeout).toBe(false);
  });

  test('when every attempt times out, retries until policy is exhausted', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          };

          if (request.signal?.aborted) {
            onAbort();
            return;
          }

          request.signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const builder = client
      .get('https://example.com/always-slow')
      .timeout(50)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 });

    const res = await builder.send();

    // Initial try + 2 retries = 3 adapter calls when maxRetryAttempts is 2
    expect(callCount).toBe(3);
    expect(res.status).toBe(0);
    expect(res.isTimeout).toBe(true);
    expect(res.isNetworkError).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('timeout');
    expect(builder.error?.isRetriesExhausted).toBe(true);
    expect(builder.error?.isTimeout).toBe(true);
  });
});

describe('HTTPClient — retry', () => {
  test('retries on 503, succeeds on 3rd attempt', async () => {
    // Reset flaky counter first
    await fetch(`${server.url}/api/reset-flaky`, { method: 'POST' });

    const client = makeClient();
    const attemptEnds: number[] = [];

    const res = await client
      .get('/api/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .onAttemptEnd((e) => attemptEnds.push(e.status))
      .send<{ attempt: number; ok: boolean }>();

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(attemptEnds.length).toBe(3); // 503, 503, 200
    expect(attemptEnds[0]).toBe(503);
    expect(attemptEnds[2]).toBe(200);
  });

  test('does not retry on 400', async () => {
    const client = makeClient();
    const attemptEnds: number[] = [];

    await client
      .get('/api/bad-request')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .onAttemptEnd((e) => attemptEnds.push(e.status))
      .send();

    expect(attemptEnds.length).toBe(1); // no retries
    expect(attemptEnds[0]).toBe(400);
  });

  test('retries a plain status 0 response when retry policy allows it', async () => {
    const attemptEnds: number[] = [];
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount < 3) {
          return Promise.resolve({
            status: 0,
            headers: {},
            body: null,
          });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const res = await client
      .get('https://example.com/status-0')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .onAttemptEnd((e) => attemptEnds.push(e.status))
      .send();

    expect(res.status).toBe(200);
    expect(attemptEnds).toEqual([0, 0, 200]);
  });

  test('attempt header carries count through redirect after retries', async () => {
    await fetch(`${server.url}/api/reset-flaky`, { method: 'POST' });

    const client = makeClient({
      includeAttemptHeader: true,
      followRedirects: true,
    });

    // /api/flaky-redirect returns 503 twice, then 302 → /api/test (which echoes headers)
    const res = await client
      .get('/api/flaky-redirect')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .send();

    expect(res.status).toBe(200);

    const body = res.body as { headers: Record<string, string> };
    // Three attempts on the initial URL, then the redirect follow-up is attempt 4.
    expect(body.headers[DEFAULT_REQUEST_ATTEMPT_HEADER]).toBe('4');
  });

  test('redirect hop retries on 503 from target', async () => {
    await fetch(`${server.url}/api/reset-flaky`, { method: 'POST' });

    const client = makeClient({ followRedirects: true });

    // /api/redirect/301-flaky-target → 301 → /api/flaky-target
    // /api/flaky-target returns 503 once, then 200 on retry
    const res = await client
      .get('/api/redirect/301-flaky-target')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .send();

    expect(res.status).toBe(200);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(true);

    const body = res.body as { ok: boolean; attempt: number };
    expect(body.ok).toBe(true);
    expect(body.attempt).toBe(2);
  });

  test('per-request retryPolicy: null disables retry', async () => {
    await fetch(`${server.url}/api/reset-flaky`, { method: 'POST' });

    const client = makeClient({
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 },
    });

    const attempts: number[] = [];

    await client
      .get('/api/flaky')
      .retryPolicy(null)
      .onAttemptEnd((e) => attempts.push(e.status))
      .send();

    expect(attempts.length).toBe(1); // retry disabled per-request
  });

  test('a progress report that arrives after the next attempt began names the attempt it came from', async () => {
    const uploadEvents: unknown[] = [];
    const downloadEvents: unknown[] = [];
    let callCount = 0;
    let firstRequest: AdapterRequest | undefined;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount === 1) {
          // Answered at once, its body still going out: the rest of this attempt's
          // progress arrives once the retry has been dispatched.
          firstRequest = request;
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        firstRequest?.onUploadProgress?.({
          loaded: 10,
          total: 10,
          progress: 1,
        });
        firstRequest?.onDownloadProgress?.({
          loaded: 3,
          total: 3,
          progress: 1,
        });
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({
      adapter,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
    });
    const res = await client
      .put('https://example.com/upload')
      .text('0123456789')
      .onUploadProgress((event) => uploadEvents.push(event))
      .onDownloadProgress((event) => downloadEvents.push(event))
      .send();

    expect(res.status).toBe(200);
    expect(callCount).toBe(2);
    expect(uploadEvents).toEqual([
      { loaded: 10, total: 10, progress: 1, attemptNumber: 1 },
    ]);
    expect(downloadEvents).toEqual([
      { loaded: 3, total: 3, progress: 1, attemptNumber: 1 },
    ]);
  });
});

describe('HTTPClient — cookies', () => {
  test('stores Set-Cookie from response and sends on next request', async () => {
    const jar = new CookieJar();
    const client = makeClient({ cookieJar: jar });

    await client.get('/api/set-cookie').send();
    expect(jar.getCookieFor('session', server.url)?.value).toBe('abc123');

    const echoRes = await client
      .get('/api/echo-cookies')
      .send<{ cookies: string }>();
    expect(echoRes.body.cookies).toContain('session=abc123');
  });

  test('two clients share the same cookie jar', async () => {
    const jar = new CookieJar();
    const client1 = new HTTPClient({ baseURL: server.url, cookieJar: jar });
    const client2 = new HTTPClient({ baseURL: server.url, cookieJar: jar });

    await client1.get('/api/set-cookie').send();
    expect(jar.getCookieFor('session', server.url)).toBeDefined();

    const res = await client2
      .get('/api/echo-cookies')
      .send<{ cookies: string }>();
    expect(res.body.cookies).toContain('session=abc123');
  });

  test('stores multiple Set-Cookie headers from one response', async () => {
    const jar = new CookieJar();
    const client = makeClient({ cookieJar: jar });

    const res = await client.get('/api/set-cookies').send<{ ok: boolean }>();

    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toEqual([
      'session=abc123; Path=/; HttpOnly',
      'theme=dark; Path=/',
    ]);
    expect(jar.getCookieFor('session', server.url)?.value).toBe('abc123');
    expect(jar.getCookieFor('theme', server.url)?.value).toBe('dark');

    const echoRes = await client
      .get('/api/echo-cookies')
      .send<{ cookies: string }>();
    expect(echoRes.body.cookies).toContain('session=abc123');
    expect(echoRes.body.cookies).toContain('theme=dark');
  });

  test('each retry attempt re-reads the cookie jar', async () => {
    const jar = new CookieJar();
    jar.setCookie({
      name: 'token',
      value: 'first',
      domain: 'example.com',
      path: '/',
      createdAt: Date.now(),
    });

    const cookiesSent: string[] = [];
    let call = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest) => {
        call++;
        cookiesSent.push(scalarHeader(request.headers, 'cookie') ?? '');
        if (call === 1) {
          return Promise.resolve({
            status: 503,
            headers: {},
            body: null,
          });
        }
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({
      baseURL: 'https://example.com',
      adapter,
      cookieJar: jar,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
    });

    await client
      .get('/api/r')
      .onAttemptEnd((e) => {
        if (e.willRetry && e.attemptNumber === 1) {
          jar.setCookie({
            name: 'token',
            value: 'second',
            domain: 'example.com',
            path: '/',
            createdAt: Date.now(),
          });
        }
      })
      .send();

    expect(cookiesSent[0]).toContain('token=first');
    expect(cookiesSent[1]).toContain('token=second');
  });

  test('Set-Cookie on a retryable error response is applied before the next attempt', async () => {
    const jar = new CookieJar();
    let call = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest) => {
        call++;
        if (call === 1) {
          return Promise.resolve({
            status: 503,
            headers: {
              'set-cookie': 'session=from503; Path=/',
              'content-type': 'text/plain',
            },
            body: new TextEncoder().encode('unavailable'),
          });
        }
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(
            JSON.stringify({
              cookie: scalarHeader(request.headers, 'cookie') ?? '',
            }),
          ),
        });
      },
    };

    const client = new HTTPClient({
      baseURL: 'https://example.com',
      adapter,
      cookieJar: jar,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
    });

    const res = await client.get('/api/r').send<{ cookie: string }>();

    expect(res.status).toBe(200);
    expect(res.body.cookie).toContain('session=from503');
    expect(
      jar.getCookieFor('session', 'https://example.com/api/r')?.value,
    ).toBe('from503');
  });
});

describe('HTTPClient — cookies across a scheme-crossing redirect', () => {
  test('an http hop in the chain cannot replace the Secure cookie the https hop set', async () => {
    // The real-world shape of the jar's store-time rule, driven through the client's
    // redirect loop rather than the jar alone: `https://` logs in and sets a Secure
    // session, redirects to an `http://` page that tries to plant its own `session`,
    // which redirects back to `https://`. MockAdapter matches routes by path, so one
    // adapter serves both schemes.
    const adapter = new MockAdapter();
    const seenCookies: Array<{ path: string; cookie: string | undefined }> = [];
    const record = (req: {
      path: string;
      headers: Record<string, string>;
    }): void => {
      seenCookies.push({ path: req.path, cookie: req.headers['cookie'] });
    };

    adapter.routes.get('/login', (req) => {
      record(req);

      return {
        status: 302,
        headers: {
          location: 'http://api.test/plain',
          'set-cookie': 'session=real; Secure; Path=/',
        },
      };
    });
    adapter.routes.get('/plain', (req) => {
      record(req);

      return {
        status: 302,
        headers: {
          location: 'https://api.test/me',
          'set-cookie': ['session=evil; Path=/', 'session=; Max-Age=0; Path=/'],
        },
      };
    });
    adapter.routes.get('/me', (req) => {
      record(req);

      return { status: 200, body: { ok: true } };
    });

    const jar = new CookieJar();
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://api.test',
      cookieJar: jar,
      followRedirects: true,
    });

    const res = await client.get('/login').send();

    expect(res.status).toBe(200);
    expect(res.redirectHistory).toEqual([
      'http://api.test/plain',
      'https://api.test/me',
    ]);
    expect(seenCookies.map((entry) => entry.path)).toEqual([
      '/login',
      '/plain',
      '/me',
    ]);
    // Nothing went to the plain-text hop, and the https hop got the real session only.
    expect(seenCookies[1]?.cookie).toBeUndefined();
    expect(seenCookies[2]?.cookie).toBe('session=real');
    expect(jar.getAllCookies()).toHaveLength(1);
    expect(jar.getCookieFor('session', 'https://api.test/')?.value).toBe(
      'real',
    );
  });
});

describe('HTTPClient — redirect scheme downgrade', () => {
  test('a 307 from https to http resends the body, with credentials stripped', async () => {
    // Pinned as policy rather than found as a bug: curl and Node's clients follow a
    // downgrade with the body intact, and this client matches them. What it must not do
    // is carry credentials across: the hop is cross-origin, so `Authorization` and the
    // jar's Secure cookie stay behind. See the redirect docs.
    const adapter = new MockAdapter();
    const seen: Array<{
      path: string;
      body: unknown;
      authorization: string | undefined;
      cookie: string | undefined;
    }> = [];

    adapter.routes.post('/upload', (req) => {
      seen.push({
        path: req.path,
        body: req.body,
        authorization: req.headers['authorization'],
        cookie: req.headers['cookie'],
      });

      return {
        status: 307,
        headers: { location: 'http://api.test/upload-plain' },
      };
    });
    adapter.routes.post('/upload-plain', (req) => {
      seen.push({
        path: req.path,
        body: req.body,
        authorization: req.headers['authorization'],
        cookie: req.headers['cookie'],
      });

      return { status: 200, body: { ok: true } };
    });

    const jar = new CookieJar();
    jar.parseSetCookieHeader('session=real; Secure', 'https://api.test/');

    const res = await new HTTPClient({
      adapter,
      baseURL: 'https://api.test',
      cookieJar: jar,
      followRedirects: true,
    })
      .post('/upload')
      .headers({ authorization: 'Bearer token' })
      .json({ a: 1 })
      .send();

    expect(res.status).toBe(200);
    expect(seen.map((entry) => entry.path)).toEqual([
      '/upload',
      '/upload-plain',
    ]);
    expect(seen[0]?.authorization).toBe('Bearer token');
    expect(seen[0]?.cookie).toBe('session=real');
    expect(seen[1]?.body).toEqual({ a: 1 });
    expect(seen[1]?.authorization).toBeUndefined();
    expect(seen[1]?.cookie).toBeUndefined();
  });
});

describe('HTTPClient — interceptors', () => {
  test('request interceptor runs before request', async () => {
    const client = makeClient({ followRedirects: true });
    client.addRequestInterceptor((req) => ({
      ...req,
      headers: { ...req.headers, 'x-injected': 'yes' },
    }));

    const res = await client
      .get('/api/test')
      .send<{ headers: Record<string, string> }>();
    expect(res.body.headers['x-injected']).toBe('yes');
  });

  test('request interceptor can rewrite the initial method before dispatch', async () => {
    const sentRequests: AdapterRequest[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sentRequests.push(request);
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor((req) => ({
      ...req,
      method: 'POST',
      body: 'rewritten-body',
    }));

    await client.get('https://example.com/original').send();

    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0]?.method).toBe('POST');
    expect(sentRequests[0]?.body).toBe('rewritten-body');
  });

  test('response observer fires after JSON response', async () => {
    const client = makeClient({ followRedirects: true });
    const statuses: number[] = [];
    client.addResponseObserver((res) => {
      statuses.push(res.status);
    });

    await client.get('/api/users/1').send();
    expect(statuses).toEqual([200]);
  });

  test('response observer receives finalized body and cloned rawBody', async () => {
    const client = makeClient({ followRedirects: true });
    const payload = { nested: { value: 1 } };
    let seenRequest: { body: unknown; rawBody: unknown } | undefined;
    let seenRawValue: number | undefined;

    client.addResponseObserver((_res, req) => {
      seenRequest = {
        body: req.body,
        rawBody: req.rawBody,
      };

      const raw = req.rawBody as { nested: { value: number } };
      seenRawValue = raw.nested.value;
      raw.nested.value = 99;
    });

    await client.post('/api/echo').json(payload).send();

    expect(seenRequest?.body).toBe(JSON.stringify({ nested: { value: 1 } }));
    expect(seenRequest?.rawBody).not.toBe(payload);
    expect(seenRawValue).toBe(1);
    expect(payload.nested.value).toBe(1);
  });

  test('response observer receives the effective request timeout', async () => {
    const client = makeClient({ followRedirects: true });
    let observedTimeout: number | undefined;

    client.addResponseObserver((_res, req) => {
      observedTimeout = req.timeout;
    });

    await client.get('/api/users/1').timeout(4_321).send();

    expect(observedTimeout).toBe(4_321);
  });

  test('response observer receives attemptNumber and requestID on AttemptRequest', async () => {
    const client = makeClient();
    let observedAttemptNumber: number | undefined;
    let observedRequestID: string | undefined;

    client.addResponseObserver((_res, req) => {
      observedAttemptNumber = req.attemptNumber;
      observedRequestID = req.requestID;
    });

    const res = await client.get('/api/users/1').send();

    expect(observedAttemptNumber).toBe(1);
    expect(observedRequestID).toBe(res.requestID);
  });

  test('response observer AttemptRequest.attemptNumber increments on retries, requestID stays consistent', async () => {
    let callCount = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> => {
        callCount++;
        if (callCount < 3) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter });
    const seen: Array<{
      attemptNumber: number | undefined;
      requestID: string | undefined;
    }> = [];

    client.addResponseObserver(
      (_res, req) => {
        seen.push({
          attemptNumber: req.attemptNumber,
          requestID: req.requestID,
        });
      },
      { phases: ['retry', 'final'] },
    );

    const res = await client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 0 })
      .send();

    expect(seen).toHaveLength(3); // two retry phases + final
    expect(seen[0].attemptNumber).toBe(1);
    expect(seen[1].attemptNumber).toBe(2);
    expect(seen[2].attemptNumber).toBe(3);
    // requestID is the same for all three
    expect(seen[0].requestID).toBe(res.requestID);
    expect(seen[1].requestID).toBe(res.requestID);
    expect(seen[2].requestID).toBe(res.requestID);
  });

  test('error observer receives requestID on best-effort snapshot for pre-dispatch failures', async () => {
    const client = makeClient();
    let observedRequestID: string | undefined;
    let observedAttemptNumber: number | undefined;

    client.addErrorObserver((err, req) => {
      observedRequestID = req.requestID;
      observedAttemptNumber = req.attemptNumber;
    });

    client.addRequestInterceptor(() => {
      throw new Error('interceptor boom');
    });

    const res = await client.get('/api/users/1').send();

    expect(res.isFailed).toBe(true);
    expect(observedRequestID).toBe(res.requestID);
    // No adapter attempt was dispatched — attemptNumber is undefined
    expect(observedAttemptNumber).toBeUndefined();
  });

  test('request interceptor failures are normalized as interceptor errors', async () => {
    const adapterCalls: string[] = [];
    const errorCodes: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        adapterCalls.push(request.requestURL);
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(() => {
      throw new Error('request interceptor blew up');
    });
    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/users');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(false);
    expect(res.isCanceled).toBe(false);
    expect(res.isTimeout).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(res.initialURL).toBe('https://example.com/users');
    expect(res.requestURL).toBe('https://example.com/users');
    expect(builder.state).toBe('failed');
    expect(builder.attemptCount).toBe(null);
    expect(builder.error?.code).toBe('interceptor_error');
    expect(builder.error?.initialURL).toBe('https://example.com/users');
    expect(builder.error?.requestURL).toBe('https://example.com/users');
    expect(builder.error?.wasRedirectDetected).toBe(false);
    expect(builder.error?.wasRedirectFollowed).toBe(false);
    expect(builder.error?.redirectHistory).toEqual([]);
    expect(builder.error?.cause?.message).toBe('request interceptor blew up');
    expect(adapterCalls).toEqual([]);
    expect(errorCodes).toEqual(['interceptor_error']);
  });

  test('request interceptor result without a method becomes interceptor_error', async () => {
    const adapterCalls: string[] = [];
    const errorCodes: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        adapterCalls.push(request.requestURL);
        return Promise.resolve({
          status: 200,
          headers: {},
          body: new Uint8Array(),
        });
      },
    };

    const client = new HTTPClient({ adapter });
    client.addRequestInterceptor(
      (request) =>
        ({
          requestURL: request.requestURL,
          headers: request.headers,
          body: request.body,
        }) as unknown as InterceptedRequest,
    );
    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.post('https://example.com/users').json({ a: 1 });
    const res = await builder.send();

    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('interceptor_error');
    expect(builder.error?.cause?.message).toMatch(
      /method is not a string \(got undefined\)/,
    );
    expect(adapterCalls).toEqual([]);
    expect(errorCodes).toEqual(['interceptor_error']);
  });

  test('initial-phase interceptor throw notifies default (final-phase) error observers', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: () =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(() => {
      throw new Error('boom');
    });

    const finalCodes: string[] = [];

    client.addErrorObserver(
      (err) => {
        finalCodes.push(err.code);
      },
      { phases: ['final'] },
    );

    await client.get('https://example.com/x').send();

    expect(finalCodes).toEqual(['interceptor_error']);
  });

  test('response observer filtered by statusCode', async () => {
    const client = makeClient({ followRedirects: true });
    const statuses: number[] = [];

    client.addResponseObserver(
      (res) => {
        statuses.push(res.status);
      },
      { statusCodes: [400] },
    );

    await client.get('/api/users/1').send();
    expect(statuses).toHaveLength(0);

    await client.get('/api/bad-request').send();
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toBe(400);
  });

  test('error observer fires on canceled request', async () => {
    const client = makeClient({ followRedirects: true });
    const codes: string[] = [];

    client.addErrorObserver((err) => {
      codes.push(err.code);
    });

    const controller = new AbortController();
    controller.abort();

    await client.get('/api/slow').signal(controller.signal).send();
    expect(codes.length).toBeGreaterThan(0);
  });

  test('remove() stops interceptor from running', async () => {
    const client = makeClient({ followRedirects: true });
    const calls: number[] = [];
    const remove = client.addRequestInterceptor((req) => {
      calls.push(1);
      return req;
    });

    await client.get('/api/test').send();
    expect(calls).toHaveLength(1);

    remove();
    await client.get('/api/test').send();
    expect(calls).toHaveLength(1); // no new call
  });
});

describe('HTTPClient — FormData upload', () => {
  test('sends FormData body', async () => {
    const client = makeClient({ followRedirects: true });
    const fd = new FormData();
    fd.append('username', 'alice');

    const res = await client
      .post('/api/upload')
      .formData(fd)
      .send<{ received: boolean; fields: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
    expect(res.body.fields.username).toBe('alice');
  });

  test('removes an inherited Content-Type so the adapter can add the multipart boundary', async () => {
    const client = makeClient({
      followRedirects: true,
      defaultHeaders: { 'Content-Type': 'application/json' },
    });
    const fd = new FormData();
    fd.append('username', 'alice');
    let contentType: string | string[] | undefined;

    client.addResponseObserver((_response, request) => {
      contentType = request.headers['content-type'];
    });

    await client.post('/api/upload').formData(fd).send();

    expect(contentType).toBeUndefined();
  });
});

describe('HTTPClient — timeout resolution', () => {
  // `Number(process.env.UNSET)` is `NaN`, and taken literally it passed the `> 0` check
  // that arms the per-attempt timer *and* the `<= 0` check that disables the
  // upload-settle wait: no timer on the attempt, and a wait that re-armed a `NaN` timer
  // every millisecond and could never expire. `Infinity` fired the attempt timer after
  // 1 ms, since the timer coerces anything past 2^31 - 1 to 1. Nullish values take the
  // default, NaN is rejected, and Infinity disables the timer on config and overrides.
  const observed = async (
    config: { timeout?: number | null },
    perRequest?: number | null,
  ): Promise<number | undefined> => {
    const client = makeClient(config);
    let seen: number | undefined;

    client.addResponseObserver((_res, req) => {
      seen = req.timeout;
    });

    const builder = client.get('/api/users/1');

    if (perRequest !== undefined) {
      builder.timeout(perRequest);
    }

    await builder.send();

    return seen;
  };

  test('nullish values take the default; invalid explicit values fail', async () => {
    expect(await observed({})).toBe(DEFAULT_TIMEOUT_MS);
    expect(await observed({ timeout: null })).toBe(DEFAULT_TIMEOUT_MS);
    expect(await observed({ timeout: 4_321 }, null)).toBe(4_321);
    expect(await observed({ timeout: 0 }, null)).toBe(0);
    for (const value of [Number.NaN, '100' as unknown as number]) {
      const configError = await observed({ timeout: value }).catch(
        (error: unknown) => error,
      );
      const requestError = await observed({ timeout: 4_321 }, value).catch(
        (error: unknown) => error,
      );
      expect(configError).toBeInstanceOf(TypeError);
      expect(requestError).toBeInstanceOf(TypeError);
    }
  });

  test('invalid per-request options throw from the method helper, before send()', () => {
    const client = makeClient();
    // Fail-fast at the call site: not a deferred request_setup_error.
    expect(() => client.get('/api/users/1', { timeout: Number.NaN })).toThrow(
      TypeError,
    );
    expect(() =>
      client.get('/api/users/1', {
        retryPolicy: { strategy: 'fixed', delayMS: Number.NaN },
      }),
    ).toThrow(TypeError);
    expect(client.listRequests().count).toBe(0);
  });

  test('null request options and builder resets inherit the client timeout', async () => {
    const client = makeClient({ timeout: 4_321 });
    const seen: Array<number | undefined> = [];
    client.addResponseObserver((_response, request) => {
      seen.push(request.timeout);
    });
    await client.get('/api/users/1', { timeout: null }).send();
    await client.get('/api/users/1').timeout(1).timeout(null).send();
    expect(seen).toEqual([4_321, 4_321]);
  });

  test('Infinity means no timeout, the same as 0', async () => {
    expect(await observed({ timeout: Number.POSITIVE_INFINITY })).toBe(0);
    expect(await observed({}, Number.POSITIVE_INFINITY)).toBe(0);
  });

  test('a finite value past the timer ceiling is clamped to it', async () => {
    expect(await observed({ timeout: MAX_TIMER_MS + 1 })).toBe(MAX_TIMER_MS);
  });

  test('zero and a negative value still disable the per-attempt timer', async () => {
    expect(await observed({ timeout: 0 })).toBe(0);
    expect(await observed({ timeout: -5 })).toBe(0);
    expect(await observed({ timeout: 4_321 }, 0)).toBe(0);
  });

  test('a NaN timeout is rejected before an upload wait starts', () => {
    // A per-request NaN must fail at the builder boundary, before the adapter
    // dispatches or starts an upload-settle wait.
    let hop = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'fetch',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        hop++;

        return Promise.resolve({
          status: 307,
          headers: { location: '/again' },
          body: null,
          requestBodySettled: new Promise(() => {}),
        });
      },
    };

    const reports: ErrorEvent[] = [];
    const onGlobalError = (event: Event): void => {
      reports.push(event as ErrorEvent);
      event.preventDefault();
    };

    globalThis.addEventListener('error', onGlobalError);

    try {
      const request = new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
        followRedirects: true,
        timeout: 100,
      })
        .post('/upload')
        .json({ a: 1 });

      expect(() => request.timeout(Number.NaN)).toThrow(TypeError);
      expect(hop).toBe(0);
      expect(reports).toHaveLength(0);
    } finally {
      globalThis.removeEventListener('error', onGlobalError);
    }
  });
});

describe('HTTPClient — redirect', () => {
  // As fetch's location URL: a `Location` with no fragment takes the request's, and one
  // with its own, even an empty one, keeps it.
  test.each([
    ['/r2', 'http://example.test/r2#sec'],
    ['/r2#other', 'http://example.test/r2#other'],
    ['/r2#', 'http://example.test/r2#'],
    ['http://other.test/r2', 'http://other.test/r2#sec'],
  ])(
    'a followed Location of %s answered for /r1#sec goes to %s',
    async (location, expected) => {
      const sentURLs: string[] = [];
      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (request: AdapterRequest): Promise<AdapterResponse> => {
          sentURLs.push(request.requestURL);
          const answer: AdapterResponse =
            sentURLs.length === 1
              ? { status: 302, headers: { location }, body: null }
              : { status: 200, headers: {}, body: null };
          return Promise.resolve(answer);
        },
      };

      const client = new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
        followRedirects: true,
      });

      const response = await client.get('/r1#sec').send();

      expect(response.status).toBe(200);
      expect(sentURLs).toEqual(['http://example.test/r1#sec', expected]);
      expect(response.requestURL).toBe(expected);
      expect(response.redirectHistory).toEqual([expected]);
    },
  );

  test('an unfollowed redirect reports the Location with the request fragment', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          ...derivedRedirectFields(request.requestURL, 302, {
            location: '/r2',
          }),
          headers: { location: '/r2' },
          body: null,
        }),
    };

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
      followRedirects: false,
    });

    const response = await client.get('/r1#sec').send();

    expect(response.detectedRedirectURL).toBe('http://example.test/r2#sec');
  });

  test('passes through detectedRedirectURL for relative redirect targets', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          detectedRedirectURL: 'https://example.com/next',
          headers: { location: '/next' },
          body: null,
        }),
    };

    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: false,
    });

    const builder = client.get('/start');
    const res = await builder.send();

    expect(res.requestURL).toBe('https://example.com/start');
    expect(res.detectedRedirectURL).toBe('https://example.com/next');
    expect(builder.error?.detectedRedirectURL).toBe('https://example.com/next');
  });

  // Cross-origin, so the target's own userinfo is not reported: no more than the client
  // would send if it followed the hop.
  test.each([
    ['https://other.test/next', 'https://other.test/next'],
    ['https://user:pass@other.test/next', 'https://other.test/next'],
  ])(
    'reports an unfollowed absolute redirect target %s in the response and error as %s',
    async (target, reported) => {
      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (_request: AdapterRequest): Promise<AdapterResponse> =>
          Promise.resolve({
            status: 302,
            detectedRedirectURL: target,
            headers: { location: target },
            body: null,
          }),
      };

      const client = new HTTPClient({
        adapter,
        baseURL: 'https://example.com',
        followRedirects: false,
      });

      const builder = client.get('/start');
      const res = await builder.send();

      expect(res.requestURL).toBe('https://example.com/start');
      expect(res.detectedRedirectURL).toBe(reported);
      expect(builder.error?.detectedRedirectURL).toBe(reported);
    },
  );

  test('does not retain detectedRedirectURL on the final followed response', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount === 1) {
          return Promise.resolve({
            status: 302,
            detectedRedirectURL: 'https://example.com/next',
            headers: { location: '/next' },
            body: null,
          });
        }

        expect(request.requestURL).toBe('https://example.com/next');

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });

    const res = await client.get('/start').send<{ ok: boolean }>();

    expect(res.status).toBe(200);
    expect(res.requestURL).toBe('https://example.com/next');
    expect(res.detectedRedirectURL).toBeUndefined();
    expect(res.redirectHistory).toEqual(['https://example.com/next']);
  });

  test("a redirect observer sees the Location the client follows, not a custom adapter's other target", async () => {
    let callCount = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        callCount++;
        return Promise.resolve<AdapterResponse>(
          callCount === 1
            ? {
                status: 302,
                wasRedirectDetected: true,
                detectedRedirectURL: 'https://other.example/c',
                headers: { location: '/next' },
                body: null,
              }
            : { status: 200, headers: {}, body: null },
        );
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });
    const seen: Array<[string | undefined, string | undefined]> = [];
    client.addResponseObserver(
      (response, _request, phase) => {
        if (phase.type === 'redirect') {
          seen.push([response.detectedRedirectURL, phase.to]);
        }
      },
      { phases: ['redirect'] },
    );

    await client.get('/start').send();

    expect(seen).toEqual([
      ['https://example.com/next', 'https://example.com/next'],
    ]);
  });

  test("a redirect observer is shown no custom adapter's target beside a Location that does not resolve", async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          wasRedirectDetected: true,
          detectedRedirectURL: 'https://other.example/c',
          headers: { location: 'http://[' },
          body: null,
        }),
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });
    const seen: Array<[string | undefined, string | undefined, boolean]> = [];
    client.addResponseObserver(
      (response, _request, phase) => {
        if (phase.type === 'redirect') {
          seen.push([
            response.detectedRedirectURL,
            phase.to,
            Object.hasOwn(response, 'detectedRedirectURL'),
          ]);
        }
      },
      { phases: ['redirect'] },
    );

    // An own field, so none is read from `Object.prototype`.
    Object.defineProperty(Object.prototype, 'detectedRedirectURL', {
      value: 'https://inherited.example/',
      configurable: true,
      writable: true,
    });
    const builder = client.get('/start');
    try {
      const response = await builder.send();

      expect(seen).toEqual([[undefined, 'http://[', true]]);
      // Nor on the response the request ends with, or its error - read while the
      // inherited target is there to be found.
      expect(builder.error?.code).toBe('request_setup_error');
      expect(Object.hasOwn(response, 'detectedRedirectURL')).toBe(true);
      expect(response.detectedRedirectURL).toBeUndefined();
      expect(builder.error?.detectedRedirectURL).toBeUndefined();
    } finally {
      delete (Object.prototype as Record<string, unknown>).detectedRedirectURL;
    }
  });

  test('a response reads no redirect target or flag from Object.prototype, followed or not', async () => {
    const answers: Record<string, AdapterResponse> = {
      '/malformed': {
        status: 302,
        headers: { location: 'http://[' },
        body: null,
      },
      '/missing': { status: 302, headers: {}, body: null },
      // A `3xx` whose body failed, with no `Location`.
      '/stream': {
        status: 302,
        headers: {},
        body: null,
        isStreamError: true,
        streamErrorCode: 'stream_response_error',
      },
      '/ok': { status: 200, headers: {}, body: null },
    };
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request): Promise<AdapterResponse> => {
        const path = new URL(request.requestURL).pathname;
        // A body cut after a `3xx`'s headers, with no `Location`: the client builds this
        // stream error's answer itself.
        return path === '/cut'
          ? Promise.reject(markResponseStreamAbort(new Error('cut'), 302, {}))
          : Promise.resolve(answers[path]);
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: false,
    });

    Object.defineProperty(Object.prototype, 'detectedRedirectURL', {
      value: 'https://inherited.example/',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'wasRedirectDetected', {
      value: true,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'undispatchedRedirect', {
      value: { url: 'https://inherited.example/', isRecorded: true },
      configurable: true,
      writable: true,
    });
    try {
      // Each on the path it is meant to cover, read while the inherited values are there.
      const malformed = client.get('/malformed');
      const malformedResponse = await malformed.send();
      expect(malformed.error?.code).toBe('redirect_disabled');
      expect(malformedResponse.detectedRedirectURL).toBeUndefined();
      expect(malformed.error?.detectedRedirectURL).toBeUndefined();

      const missing = client.get('/missing');
      const missingResponse = await missing.send();
      expect(missingResponse.status).toBe(302);
      expect(missingResponse.wasRedirectDetected).toBe(true);
      expect(missingResponse.detectedRedirectURL).toBeUndefined();

      const stream = client.get('/stream');
      const streamResponse = await stream.send();
      expect(streamResponse.isStreamError).toBe(true);
      expect(streamResponse.detectedRedirectURL).toBeUndefined();
      expect(stream.error?.detectedRedirectURL).toBeUndefined();

      const cut = client.get('/cut');
      const cutResponse = await cut.send();
      expect(cut.error?.code).toBe('stream_response_error');
      expect(cutResponse.status).toBe(302);
      expect(cutResponse.detectedRedirectURL).toBeUndefined();
      expect(cut.error?.detectedRedirectURL).toBeUndefined();

      const ok = await client.get('/ok').send();
      expect(ok.status).toBe(200);
      expect(ok.wasRedirectDetected).toBe(false);
      expect(ok.wasRedirectFollowed).toBe(false);
      expect(ok.detectedRedirectURL).toBeUndefined();
    } finally {
      delete (Object.prototype as Record<string, unknown>).detectedRedirectURL;
      delete (Object.prototype as Record<string, unknown>).wasRedirectDetected;
      delete (Object.prototype as Record<string, unknown>).undispatchedRedirect;
    }
  });

  test('a lazy redirect target that throws is not read for an answer that is no redirect', async () => {
    class LazyAnswer {
      public readonly status = 200;
      public readonly headers = { 'content-type': 'text/plain' };
      public readonly body = new TextEncoder().encode('ok');
      public get detectedRedirectURL(): string {
        throw new Error('no redirect target');
      }
    }
    const adapter: HTTPAdapter = {
      getType: () => 'fetch',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve(new LazyAnswer() as unknown as AdapterResponse),
    };
    const client = new HTTPClient({ adapter, baseURL: 'https://example.com' });
    const builder = client.get('/ok');
    const response = await builder.send();

    expect(builder.error).toBeNull();
    expect(response.status).toBe(200);
    expect(response.body).toBe('ok');
    expect(response.detectedRedirectURL).toBeUndefined();
  });

  test('a redirect whose body cannot be decoded reports the target as the server wrote it', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          headers: {
            location: 'https://srv:pw@example.com/next',
            'content-type': 'text/plain',
          },
          body: new TextEncoder().encode('moved'),
        }),
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });
    const original = globalThis.TextDecoder;

    let builder;
    try {
      globalThis.TextDecoder = class {
        constructor() {
          throw new RangeError('no decoder here');
        }
      } as unknown as typeof TextDecoder;
      builder = client.get('/start');
      await builder.send();
    } finally {
      globalThis.TextDecoder = original;
    }

    // It ends on this redirect, unfollowed, as any redirect the request ends on reports.
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.detectedRedirectURL).toBe(
      'https://srv:pw@example.com/next',
    );
  });

  test('a redirect body is decoded once, so a decoder that fails once still ends the request', async () => {
    let calls = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        calls++;
        return Promise.resolve({
          status: 302,
          headers: { location: '/next', 'content-type': 'text/plain' },
          body: new TextEncoder().encode('moved'),
        });
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });
    const Original = globalThis.TextDecoder;
    let constructed = 0;

    let builder;
    let response;
    try {
      globalThis.TextDecoder = class {
        constructor() {
          constructed++;
          if (constructed === 1) {
            throw new RangeError('no decoder this time');
          }
          return new Original();
        }
      } as unknown as typeof TextDecoder;
      builder = client.get('/start');
      response = await builder.send();
    } finally {
      globalThis.TextDecoder = Original;
    }

    expect(builder.error?.code).toBe('adapter_error');
    expect(response.isFailed).toBe(true);
    expect(calls).toBe(1);
    expect(constructed).toBe(1);
  });

  test('an attempt result reads no redirect metadata from Object.prototype', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request): Promise<AdapterResponse> => {
        const path = new URL(request.requestURL).pathname;
        if (path === '/cut') {
          // A body cut after a `3xx`'s headers, with a `Location`: a stream error to
          // return, not a redirect to follow.
          return Promise.reject(
            markResponseStreamAbort(new Error('cut'), 302, {
              location: '/next',
            }),
          );
        }
        if (path === '/down') {
          // No answer at all: the adapter fails before any headers arrive.
          return Promise.reject(new Error('down'));
        }
        if (path === '/start') {
          return Promise.resolve({
            status: 302,
            headers: { location: '/next' },
            body: null,
          });
        }
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });
    const inherited: Record<string, unknown> = {
      redirectRequestHeaders: {},
      isHopUndispatched: true,
      wasRedirectDetected: true,
      answeredResponse: {
        status: 302,
        headers: { location: '/inherited' },
        wasRedirectDetected: true,
        detectedRedirectURL: 'https://inherited.example/',
      },
    };
    for (const [name, value] of Object.entries(inherited)) {
      Object.defineProperty(Object.prototype, name, {
        value,
        configurable: true,
        writable: true,
      });
    }

    try {
      const cut = client.get('/cut');
      const cutResponse = await cut.send();
      expect(cut.error?.code).toBe('stream_response_error');
      expect(cutResponse.status).toBe(302);
      expect(cutResponse.redirectHistory).toEqual([]);

      const followed = await client.get('/start').send();
      expect(followed.status).toBe(200);
      expect(followed.wasRedirectFollowed).toBe(true);
      expect(followed.redirectHistory).toEqual(['https://example.com/next']);

      const ok = await client.get('/ok').send();
      expect(ok.wasRedirectDetected).toBe(false);

      const down = client.get('/down');
      const downResponse = await down.send();
      expect(down.error?.code).toBe('adapter_error');
      expect(downResponse.status).toBe(0);
      expect(downResponse.headers).toEqual({});
      expect(downResponse.wasRedirectDetected).toBe(false);
      expect(downResponse.detectedRedirectURL).toBeUndefined();
    } finally {
      for (const name of Object.keys(inherited)) {
        delete (Object.prototype as Record<string, unknown>)[name];
      }
    }
  });

  test('a request ending at an unfollowed redirect reads no stream flag from Object.prototype', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          headers: { location: '/next' },
          body: null,
        }),
    };
    const unfollowing = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: false,
    });
    const limited = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
      maxRedirects: 1,
    });
    // A body cut after a `302`'s headers: the client synthesizes the stream error's
    // answer, and with redirects off the redirect is still the outcome.
    const cutUnfollowing = new HTTPClient({
      adapter: {
        getType: () => 'node',
        send: (): Promise<AdapterResponse> =>
          Promise.reject(
            markResponseStreamAbort(new Error('cut'), 302, {
              location: '/next',
            }),
          ),
      },
      baseURL: 'https://example.com',
      followRedirects: false,
    });
    const inherited: Record<string, unknown> = {
      isStreamError: true,
      isStreamed: true,
      isTransportError: true,
    };
    for (const [name, value] of Object.entries(inherited)) {
      Object.defineProperty(Object.prototype, name, {
        value,
        configurable: true,
        writable: true,
      });
    }

    try {
      for (const [client, code] of [
        [unfollowing, 'redirect_disabled'],
        [limited, 'redirect_loop'],
        [cutUnfollowing, 'redirect_disabled'],
      ] as const) {
        const builder = client.get('/start');
        const response = await builder.send();
        expect(builder.error?.code).toBe(code);
        expect(response.status).toBe(0);
        expect(Object.hasOwn(response, 'isStreamError')).toBe(true);
        expect(response.isStreamError).toBe(false);
        expect(response.isStreamed).toBe(false);
        expect(response.isNetworkError).toBe(false);
        expect(response.wasRedirectDetected).toBe(true);
        expect(response.detectedRedirectURL).toBe('https://example.com/next');
      }
    } finally {
      for (const name of Object.keys(inherited)) {
        delete (Object.prototype as Record<string, unknown>)[name];
      }
    }
  });

  test('a body that fails to decode reports no upload outcome from Object.prototype', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        }),
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
    });
    const Original = globalThis.TextDecoder;
    Object.defineProperty(Object.prototype, 'requestBodySettled', {
      value: Promise.resolve(new Error('inherited upload')),
      configurable: true,
      writable: true,
    });

    let builder;
    let response;
    try {
      globalThis.TextDecoder = class {
        constructor() {
          throw new RangeError('no decoder');
        }
      } as unknown as typeof TextDecoder;
      builder = client.get('/data');
      response = await builder.send();
    } finally {
      globalThis.TextDecoder = Original;
      delete (Object.prototype as Record<string, unknown>).requestBodySettled;
    }

    expect(builder.error?.code).toBe('adapter_error');
    expect(response.status).toBe(200);
    // A bodiless `GET` reports no upload: the field is absent, not inherited and copied.
    expect(Object.hasOwn(response, 'requestBodySettled')).toBe(false);
  });

  test('an answer whose body getter throws keeps its status and headers', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        const answer = {
          status: 206,
          headers: { 'content-range': 'bytes 0-1/10' },
        };
        Object.defineProperty(answer, 'body', {
          enumerable: true,
          get(): never {
            throw new Error('body unreadable');
          },
        });
        return Promise.resolve(answer as unknown as AdapterResponse);
      },
    };
    const client = new HTTPClient({ adapter, baseURL: 'https://example.com' });

    const builder = client.get('/range');
    const response = await builder.send();

    expect(builder.error?.code).toBe('adapter_error');
    expect(response.status).toBe(206);
    expect(response.headers['content-range']).toBe('bytes 0-1/10');
  });

  test("an answer whose body or headers cannot be read keeps the adapter's own redirect report", async () => {
    const answers: (() => object)[] = [
      // A status-0 answer whose header record is refused.
      () => ({
        status: 0,
        headers: 'not a record',
        body: null,
        wasRedirectDetected: true,
        detectedRedirectURL: 'https://example.com/adapter-target',
      }),
      // A 302 whose `Location` names another target than the adapter's, its body getter
      // throwing: the adapter's target stands.
      () => {
        const answer = {
          status: 302,
          headers: { location: '/from-header' },
          wasRedirectDetected: true,
          detectedRedirectURL: 'https://example.com/adapter-target',
        };
        Object.defineProperty(answer, 'body', {
          enumerable: true,
          get(): never {
            throw new Error('body unreadable');
          },
        });
        return answer;
      },
    ];
    for (const [index, answer] of answers.entries()) {
      const client = new HTTPClient({
        adapter: {
          getType: () => 'node',
          send: () => Promise.resolve(answer() as unknown as AdapterResponse),
        },
        baseURL: 'https://example.com',
        followRedirects: false,
      });

      const builder = client.get('/start');
      const response = await builder.send();

      // A body that cannot be read fails only an answer that delivers it: a redirect not
      // followed delivers none, and is refused as the redirect it is.
      expect(builder.error?.code).toBe(
        index === answers.length - 1 ? 'redirect_disabled' : 'adapter_error',
      );
      expect(response.wasRedirectDetected).toBe(true);
      expect(response.detectedRedirectURL).toBe(
        'https://example.com/adapter-target',
      );
    }
  });

  test('a target the adapter names beside a false flag is not reported for a redirect its status shows', async () => {
    const client = new HTTPClient({
      adapter: {
        getType: () => 'node',
        send: () =>
          Promise.resolve({
            status: 302,
            headers: { location: '/actual' },
            body: null,
            wasRedirectDetected: false,
            detectedRedirectURL: 'https://example.com/stale',
          }),
      },
      baseURL: 'https://example.com',
      followRedirects: false,
    });

    const builder = client.get('/start');
    const response = await builder.send();

    expect(builder.error?.code).toBe('redirect_disabled');
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://example.com/actual');
  });

  test("an answer whose redirect target cannot be read keeps the adapter's flag", async () => {
    const answer = {
      status: 0,
      headers: {},
      body: null,
      wasRedirectDetected: true,
    };
    Object.defineProperty(answer, 'detectedRedirectURL', {
      enumerable: true,
      get(): never {
        throw new Error('target unreadable');
      },
    });
    const client = new HTTPClient({
      adapter: {
        getType: () => 'node',
        send: () => Promise.resolve(answer as unknown as AdapterResponse),
      },
      baseURL: 'https://example.com',
      followRedirects: false,
    });

    const builder = client.get('/start');
    const response = await builder.send();

    expect(builder.error?.code).toBe('adapter_error');
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBeUndefined();
  });

  test('the body of an answer that has none is never read', async () => {
    class Answer {
      public headers = {};
      constructor(public status: number) {}
      public get body(): never {
        throw new Error('body unreadable');
      }
    }
    for (const [method, status] of [
      ['GET', 204],
      ['HEAD', 200],
    ] as const) {
      const client = new HTTPClient({
        adapter: {
          getType: () => 'node',
          send: () =>
            Promise.resolve(new Answer(status) as unknown as AdapterResponse),
        },
        baseURL: 'https://example.com',
      });

      const builder =
        method === 'GET' ? client.get('/none') : client.head('/none');
      const response = await builder.send();

      expect(builder.error).toBeNull();
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
    }
  });

  test("an adapter's redirect target beside its explicit false flag is never read", async () => {
    class Answer {
      public status = 302;
      public headers = { location: '/next' };
      public body = null;
      public wasRedirectDetected = false;
      public get detectedRedirectURL(): string {
        throw new Error('target unreadable');
      }
    }
    const ownGetter = {
      status: 302,
      headers: { location: '/next' },
      body: null,
      wasRedirectDetected: false,
    };
    Object.defineProperty(ownGetter, 'detectedRedirectURL', {
      enumerable: true,
      get(): never {
        throw new Error('target unreadable');
      },
    });

    for (const answer of [new Answer(), ownGetter]) {
      const client = new HTTPClient({
        adapter: {
          getType: () => 'node',
          send: () => Promise.resolve(answer as unknown as AdapterResponse),
        },
        baseURL: 'https://example.com',
        followRedirects: false,
      });

      const builder = client.get('/start');
      const response = await builder.send();

      expect(builder.error?.code).toBe('redirect_disabled');
      expect(response.wasRedirectDetected).toBe(true);
      expect(response.detectedRedirectURL).toBe('https://example.com/next');
    }
  });

  test('read-only redirect fields on Object.prototype do not refuse the adapter its own', async () => {
    for (const key of ['wasRedirectDetected', 'detectedRedirectURL']) {
      Object.defineProperty(Object.prototype, key, {
        value: undefined,
        writable: false,
        configurable: true,
      });
    }
    try {
      const client = new HTTPClient({
        adapter: {
          getType: () => 'node',
          send: () =>
            Promise.resolve({
              status: 302,
              headers: { location: '/next' },
              body: null,
              wasRedirectDetected: true,
              detectedRedirectURL: 'https://example.com/next',
            }),
        },
        baseURL: 'https://example.com',
        followRedirects: false,
      });

      const builder = client.get('/start');
      const response = await builder.send();

      expect(builder.error?.code).toBe('redirect_disabled');
      expect(response.detectedRedirectURL).toBe('https://example.com/next');
    } finally {
      for (const key of ['wasRedirectDetected', 'detectedRedirectURL']) {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
  });

  test('a cookie jar that rewrites a 3xx before it throws changes neither its headers nor the redirect reported', async () => {
    const rewrites: ((headers: Record<string, unknown>) => void)[] = [
      (headers) => {
        delete headers.location;
      },
      (headers) => {
        Object.defineProperty(headers, 'location', {
          get(): never {
            throw new Error('location unreadable');
          },
        });
      },
    ];
    // An answer read whole, and a body stream cut after the headers arrived.
    const sends: (() => Promise<AdapterResponse>)[] = [
      () =>
        Promise.resolve({
          status: 302,
          headers: { location: '/next' },
          body: null,
        }),
      () =>
        Promise.reject(
          markResponseStreamAbort(new Error('cut'), 302, { location: '/next' }),
        ),
    ];
    for (const [rewrite, send] of rewrites.flatMap((rewrite) =>
      sends.map((send) => [rewrite, send] as const),
    )) {
      const jar = new CookieJar();
      const refusal = spyOn(jar, 'processResponseHeaders').mockImplementation(
        (headers) => {
          rewrite(headers);
          throw new Error('jar refused');
        },
      );
      try {
        const client = new HTTPClient({
          adapter: { getType: () => 'node', send },
          baseURL: 'https://example.com',
          cookieJar: jar,
        });

        const builder = client.get('/start');
        const response = await builder.send();

        expect(builder.error?.code).toBe('adapter_error');
        expect(builder.error?.message).toBe(
          'Cookie jar failed to process response headers',
        );
        expect(response.status).toBe(302);
        expect(JSON.parse(JSON.stringify(response.headers))).toEqual({
          location: '/next',
        });
        expect(response.wasRedirectDetected).toBe(true);
        expect(response.detectedRedirectURL).toBe('https://example.com/next');
      } finally {
        refusal.mockRestore();
      }
    }
  });

  test('a cancel while an answered 3xx is read keeps the redirect it showed, as the answer reported it', async () => {
    // A body getter that cancels, then throws or answers, with redirects followed or
    // not: the request is canceled before any hop is followed every way, and reports
    // the same target.
    const cases = [true, false].flatMap((isFollowing) =>
      [true, false].flatMap((doesThrow) =>
        [undefined, 'https://example.com/adapter'].map(
          (adapterTarget) => [isFollowing, doesThrow, adapterTarget] as const,
        ),
      ),
    );
    for (const [isFollowing, doesThrow, adapterTarget] of cases) {
      // The getter runs once `send()` is under way, after `builder` is assigned.
      const client = new HTTPClient({
        adapter: {
          getType: () => 'node',
          send: () => {
            const answer = {
              status: 302,
              headers: { location: '/next' },
              ...(adapterTarget !== undefined
                ? {
                    wasRedirectDetected: true,
                    detectedRedirectURL: adapterTarget,
                  }
                : {}),
            };
            Object.defineProperty(answer, 'body', {
              enumerable: true,
              get(): null {
                builder.cancel('stop');
                if (doesThrow) {
                  throw new Error('body unreadable');
                }
                return null;
              },
            });
            return Promise.resolve(answer as unknown as AdapterResponse);
          },
        },
        baseURL: 'https://example.com',
        followRedirects: isFollowing,
      });

      const builder = client.get('/start');
      const response = await builder.send();

      expect(response.isCanceled).toBe(true);
      expect(response.redirectHistory).toEqual([]);
      expect(response.wasRedirectDetected).toBe(true);
      expect(response.detectedRedirectURL).toBe(
        adapterTarget ?? 'https://example.com/next',
      );
    }
  });

  test("a custom adapter's own redirect target is kept when it leaves the flag unset", async () => {
    const answers: AdapterResponse[] = [
      // No `Location`: the target is the adapter's alone.
      {
        status: 302,
        headers: {},
        body: null,
        detectedRedirectURL: 'https://example.com/elsewhere',
      },
      // A `Location` naming another target: the adapter's word stands.
      {
        status: 302,
        headers: { location: '/from-header' },
        body: null,
        detectedRedirectURL: 'https://example.com/elsewhere',
      },
    ];
    for (const answer of answers) {
      const client = new HTTPClient({
        adapter: {
          getType: () => 'node',
          send: () => Promise.resolve({ ...answer }),
        },
        baseURL: 'https://example.com',
        followRedirects: false,
      });

      const response = await client.get('/start').send();

      expect(response.wasRedirectDetected).toBe(true);
      expect(response.detectedRedirectURL).toBe(
        'https://example.com/elsewhere',
      );
    }
  });

  test("MockAdapter's observers are not shown a bodiless request's Content-Length its route never received", async () => {
    const adapter = new MockAdapter();
    const received: unknown[] = [];
    adapter.routes.get('/empty', (request) => {
      received.push(request.headers['content-length']);
      return { status: 200 };
    });
    const client = new HTTPClient({ adapter, baseURL: 'https://example.com' });
    const observed: unknown[] = [];
    client.addResponseObserver((_response, request) => {
      observed.push(request.headers['content-length']);
    });

    await client.get('/empty').headers({ 'content-length': '7' }).send();

    expect(received).toEqual([undefined]);
    expect(observed).toEqual([undefined]);
  });

  test("a custom adapter is handed a bodiless request's Content-Length as the caller set it", async () => {
    const sent: AdapterRequest[] = [];
    const client = new HTTPClient({
      adapter: {
        getType: () => 'node',
        send: (request) => {
          sent.push(request);
          return Promise.resolve({ status: 200, headers: {}, body: null });
        },
      },
      baseURL: 'https://example.com',
    });

    await client.post('/empty').headers({ 'content-length': '0' }).send();

    expect(sent).toHaveLength(1);
    expect(sent[0].headers['content-length']).toBe('0');
  });

  test('the response builder reads none of its options through their prototype', () => {
    const client = new HTTPClient({ adapter: new MockAdapter() });
    let getterReads = 0;
    const optionsPrototype = {};
    for (const name of [
      'wasRedirectDetected',
      'undispatchedRedirect',
      'answeredResponse',
    ]) {
      Object.defineProperty(optionsPrototype, name, {
        get(): unknown {
          getterReads++;
          return name === 'wasRedirectDetected'
            ? true
            : { url: 'https://inherited.example/', isRecorded: true };
        },
      });
    }
    const options = Object.assign(Object.create(optionsPrototype) as object, {
      adapterResponse: { status: 200, headers: {}, body: null },
      requestID: 'r1',
      wasCanceled: false,
      wasTimeout: false,
      initialURL: 'https://example.com/x',
      requestURL: 'https://example.com/x',
      redirectHistory: [],
    });
    const buildResponse = Reflect.get(
      HTTPClient.prototype,
      '_buildResponse',
    ) as (options: object) => HTTPResponse<unknown>;

    const response = Reflect.apply(buildResponse, client, [options]);

    expect(response.status).toBe(200);
    expect(response.wasRedirectDetected).toBe(false);
    expect(response.wasRedirectFollowed).toBe(false);
    expect(response.detectedRedirectURL).toBeUndefined();
    expect(getterReads).toBe(0);
  });

  test('a redirect observer reads no answer flag from Object.prototype', async () => {
    let callCount = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> => {
        callCount++;
        return Promise.resolve<AdapterResponse>(
          callCount === 1
            ? { status: 302, headers: { location: '/next' }, body: null }
            : { status: 200, headers: {}, body: null },
        );
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });
    const seen: boolean[] = [];
    client.addResponseObserver(
      (response) => {
        seen.push(response.isStreamError);
      },
      { phases: ['redirect'] },
    );

    Object.defineProperty(Object.prototype, 'isStreamError', {
      value: true,
      configurable: true,
      writable: true,
    });
    try {
      await client.get('/start').send();
    } finally {
      delete (Object.prototype as Record<string, unknown>).isStreamError;
    }

    expect(seen).toEqual([false]);
  });

  test("with redirects off, a custom adapter's own target is reported beside its Location", async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          wasRedirectDetected: true,
          detectedRedirectURL: 'https://other.example/c',
          headers: { location: '/next' },
          body: null,
        }),
    };
    const response = await new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: false,
    })
      .get('/start')
      .send();

    expect(response.detectedRedirectURL).toBe('https://other.example/c');
  });

  test('XHR-style redirect detection keeps requestURL and exposes detectedRedirectURL', async () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

    const adapter: HTTPAdapter = {
      getType: () => 'xhr',
      send: () =>
        Promise.resolve({
          status: 0,
          wasRedirectDetected: true,
          detectedRedirectURL: 'https://example.com/redirected',
          headers: {},
          body: null,
        }),
    };

    const client = new HTTPClient({
      baseURL: 'https://example.com',
      adapter,
      followRedirects: false,
    });

    const builder = client.get('/start');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.requestURL).toBe('https://example.com/start');
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(false);
    expect(res.detectedRedirectURL).toBe('https://example.com/redirected');
    expect(builder.error?.code).toBe('redirect_disabled');
    expect(builder.error?.requestURL).toBe('https://example.com/start');
    expect(builder.error?.detectedRedirectURL).toBe(
      'https://example.com/redirected',
    );
  });

  test('disabled redirects settle as redirect_disabled on server responses', async () => {
    const client = makeClient();
    const builder = client.get('/api/redirect/301');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(res.initialURL).toBe(`${server.url}/api/redirect/301`);
    expect(res.requestURL).toBe(`${server.url}/api/redirect/301`);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(false);
    expect(res.detectedRedirectURL).toBe(`${server.url}/api/test`);
    expect(res.redirectHistory).toEqual([]);
    expect(builder.error?.code).toBe('redirect_disabled');
    expect(builder.error?.wasRedirectDetected).toBe(true);
    expect(builder.error?.wasRedirectFollowed).toBe(false);
    expect(builder.error?.detectedRedirectURL).toBe(`${server.url}/api/test`);
    expect(builder.error?.message).toBe(
      'Redirect encountered while redirects are disabled',
    );
  });

  test('follows 301 redirect by default and exposes initialURL and requestURL', async () => {
    const client = makeClient({ followRedirects: true });
    const res = await client
      .get('/api/redirect/301')
      .send<{ headers: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.initialURL).toBe(`${server.url}/api/redirect/301`);
    expect(res.requestURL).toBe(`${server.url}/api/test`);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(true);
    expect(res.redirectHistory).toEqual([`${server.url}/api/test`]);
  });

  test('onAttemptStart/onAttemptEnd cover redirect follow-up with hopNumber and RedirectHopInfo', async () => {
    const client = makeClient({ followRedirects: true });
    const requested = `${server.url}/api/redirect/301`;
    const starts: Array<{
      attemptNumber: number;
      isRetry: boolean;
      hopNumber?: number;
      initialURL?: string;
    }> = [];
    const ends: Array<{
      attemptNumber: number;
      status: number;
      hopNumber?: number;
      redirect?: { hop: number; statusCode: number };
    }> = [];

    const res = await client
      .get('/api/redirect/301')
      .onAttemptStart((e) =>
        starts.push({
          attemptNumber: e.attemptNumber,
          isRetry: e.isRetry,
          hopNumber: e.hopNumber,
          initialURL: e.initialURL,
        }),
      )
      .onAttemptEnd((e) =>
        ends.push({
          attemptNumber: e.attemptNumber,
          status: e.status,
          hopNumber: e.hopNumber,
          redirect: e.redirect
            ? { hop: e.redirect.hop, statusCode: e.redirect.statusCode }
            : undefined,
        }),
      )
      .send<{ headers: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(starts).toEqual([
      {
        attemptNumber: 1,
        isRetry: false,
        hopNumber: undefined,
        initialURL: requested,
      },
      {
        attemptNumber: 2,
        isRetry: false,
        hopNumber: 1,
        initialURL: requested,
      },
    ]);
    expect(ends).toEqual([
      {
        attemptNumber: 1,
        status: 301,
        hopNumber: undefined,
        redirect: undefined,
      },
      {
        attemptNumber: 2,
        status: 200,
        hopNumber: 1,
        redirect: { hop: 1, statusCode: 301 },
      },
    ]);
  });

  test('cross-origin redirect preserves safelisted headers under lowercase keys', async () => {
    const followUpHeaders: Array<Record<string, string | string[]>> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://alpha.example/start') {
          return Promise.resolve({
            status: 307,
            headers: { location: 'https://beta.other/dest' },
            body: null,
          });
        }

        followUpHeaders.push({ ...request.headers });
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({
      adapter,
      followRedirects: true,
      includeRequestID: true,
    });

    client.addRequestInterceptor((req) => ({
      ...req,
      headers: {
        ...req.headers,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Api-Key': 'leak-test',
      },
    }));

    const res = await client
      .post('https://alpha.example/start')
      .text('{}')
      .send();

    expect(followUpHeaders).toHaveLength(1);
    const h = followUpHeaders[0];
    expect(Object.keys(h).every((k) => k === k.toLowerCase())).toBe(true);
    expect(h.accept).toBe('application/json');
    // Interceptor safelisted Content-Type (any casing) must not be overwritten by serializeBody.
    expect(h['content-type']).toMatch(/^application\/json/);
    expect(h['x-api-key']).toBeUndefined();
    expect(h[DEFAULT_REQUEST_ID_HEADER]).toBe(res.requestID);
  });

  test('cross-origin redirect strips userinfo from the Location URL', async () => {
    // `user:pass@` in a URL is `Authorization: Basic` by another name - `NodeAdapter`
    // copies it onto `options.auth` and `fetch` sends it. A hop that has the caller's
    // `Authorization` stripped for crossing origins must not get credentials handed back
    // by the very response that redirected it.
    const followUps: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://api.example/start') {
          return Promise.resolve({
            status: 302,
            headers: { location: 'https://admin:secret@internal.other/admin' },
            body: null,
          });
        }

        followUps.push(request.requestURL);
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    const res = await client
      .get('https://api.example/start', {
        headers: { authorization: 'Bearer caller-token' },
      })
      .send();

    expect(followUps).toEqual(['https://internal.other/admin']);
    // The hop is recorded without the credentials too: observers and errors read this.
    expect(res.redirectHistory).toEqual(['https://internal.other/admin']);
    expect(JSON.stringify(res.redirectHistory)).not.toContain('secret');
  });

  test('a same-origin redirect hop is sent without the userinfo in its Location URL', async () => {
    // No hop carries URL credentials: the request's own `Authorization` carries through
    // a same-origin hop by the header rule instead.
    const followUps: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://api.example/start') {
          return Promise.resolve({
            status: 302,
            headers: { location: 'https://admin:secret@api.example/next' },
            body: null,
          });
        }

        followUps.push(request.requestURL);
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    await client.get('https://api.example/start').send();

    expect(followUps).toEqual(['https://api.example/next']);
  });

  test('a non-http(s) Location is a request_setup_error, not an interceptor_error', async () => {
    // No interceptor ran, so a message saying one rewrote the URL - and a code monitors
    // key on for *their own* interceptors - named the wrong thing entirely.
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          headers: { location: 'file:///etc/passwd' },
          body: null,
        }),
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    const builder = client.get('https://api.example/start');
    const res = await builder.send();

    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('request_setup_error');
    // Named by its scheme; the path stays out of the message.
    expect(builder.error?.cause?.message).toContain('(got file:)');
    expect(builder.error?.cause?.message).not.toContain('/etc/passwd');
  });

  test('a redirect interceptor still sees a non-http(s) Location and can rescue it', async () => {
    // Refusing the scheme *before* the interceptors would take the hop away from them
    // entirely - and rewriting `requestURL` in the redirect phase is the documented way
    // to steer or reject a hop. The refusal happens after they run, so an interceptor
    // that fixes the target still gets to.
    const seen: string[] = [];
    const followUps: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://api.example/start') {
          return Promise.resolve({
            status: 302,
            headers: { location: 'ftp://files.example/dump' },
            body: null,
          });
        }

        followUps.push(request.requestURL);
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    client.addRequestInterceptor(
      (req) => {
        seen.push(req.requestURL);

        return { ...req, requestURL: 'https://api.example/rescued' };
      },
      { phases: ['redirect'] },
    );

    const res = await client.get('https://api.example/start').send();

    expect(seen).toEqual(['ftp://files.example/dump']);
    expect(followUps).toEqual(['https://api.example/rescued']);
    expect(res.status).toBe(200);
  });

  test('a redirect interceptor can cancel a non-http(s) Location as a cancel', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          headers: { location: 'file:///etc/passwd' },
          body: null,
        }),
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    client.addRequestInterceptor(
      () => ({ cancel: true, reason: 'bad scheme' }),
      {
        phases: ['redirect'],
      },
    );

    const res = await client.get('https://api.example/start').send();

    expect(res.isCanceled).toBe(true);
  });

  test('a custom adapter silent on redirect fields has them read from the status and Location', async () => {
    let hop = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> => {
        hop++;

        const answer: AdapterResponse =
          hop === 1
            ? { status: 302, headers: { location: '/next' }, body: null }
            : { status: 200, headers: {}, body: null };

        return Promise.resolve(answer);
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const seen: Array<{ detected: boolean; url: string | undefined }> = [];

    client.addResponseObserver(
      (response) => {
        seen.push({
          detected: response.wasRedirectDetected,
          url: response.detectedRedirectURL,
        });
      },
      { phases: ['redirect'] },
    );

    const res = await client.get('https://api.example/start').send();

    expect(res.status).toBe(200);
    expect(seen).toEqual([{ detected: true, url: 'https://api.example/next' }]);
  });

  test('same-origin redirect preserves caller-supplied Cookie header without a jar', async () => {
    const followUpHeaders: Array<Record<string, string | string[]>> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://example.com/start') {
          return Promise.resolve({
            status: 307,
            headers: { location: 'https://example.com/dest' },
            body: null,
          });
        }

        followUpHeaders.push({ ...request.headers });
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    await client
      .get('https://example.com/start', {
        headers: { cookie: 'sid=123' },
      })
      .send();

    expect(followUpHeaders).toHaveLength(1);
    expect(followUpHeaders[0].cookie).toBe('sid=123');
  });

  test('cross-host redirects store response cookies at the source and send only target cookies', async () => {
    const jar = new CookieJar();
    jar.parseSetCookieHeader('target=2; Secure', 'https://other.example/');
    const seen: Array<Record<string, string | string[]>> = [];
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request): Promise<AdapterResponse> => {
        seen.push({ ...request.headers });
        if (request.requestURL === 'https://example.com/start') {
          return Promise.resolve({
            status: 302,
            headers: {
              location: 'https://other.example/dest',
              'set-cookie': ['source=1; Secure; Path=/'],
            },
            body: null,
          });
        }
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };
    const client = new HTTPClient({
      adapter,
      cookieJar: jar,
      followRedirects: true,
    });
    await client.get('https://example.com/start').send();
    expect(seen).toHaveLength(2);
    expect(seen[1].cookie).toBe('target=2');
    expect(jar.getCookieHeaderString('https://example.com/')).toBe('source=1');
    expect(jar.getCookieHeaderString('https://other.example/')).toBe(
      'target=2',
    );
  });

  test('cross-origin redirect strips caller-supplied Cookie without a jar or interceptor', async () => {
    const followUpHeaders: Array<Record<string, string | string[]>> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://example.com/start') {
          return Promise.resolve({
            status: 302,
            headers: { location: 'https://other.example/dest' },
            body: null,
          });
        }

        followUpHeaders.push({ ...request.headers });
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    await client
      .get('https://example.com/start', {
        headers: { cookie: 'sid=123' },
      })
      .send();

    expect(followUpHeaders).toHaveLength(1);
    expect(followUpHeaders[0].cookie).toBeUndefined();
  });

  test('redirect interceptor cannot leak sensitive headers after rewriting to a cross-origin target', async () => {
    const followUpHeaders: Array<Record<string, string | string[]>> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://example.com/start') {
          return Promise.resolve({
            status: 307,
            headers: { location: 'https://example.com/dest' },
            body: null,
          });
        }

        followUpHeaders.push({ ...request.headers });
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(
      (req, phase) => {
        if (phase.type !== 'redirect') {
          return req;
        }

        return {
          ...req,
          requestURL: 'https://other.example/dest',
          headers: {
            ...req.headers,
            authorization: 'Bearer secret',
            cookie: 'sid=123',
            'x-api-key': 'should-not-leak',
          },
        };
      },
      { phases: ['redirect'] },
    );

    await client
      .get('https://example.com/start', {
        headers: {
          accept: 'application/json',
          authorization: 'Bearer root',
          cookie: 'sid=orig',
        },
      })
      .send();

    expect(followUpHeaders).toHaveLength(1);
    expect(followUpHeaders[0].accept).toBe('application/json');
    expect(followUpHeaders[0].authorization).toBeUndefined();
    expect(followUpHeaders[0].cookie).toBeUndefined();
    expect(followUpHeaders[0]['x-api-key']).toBeUndefined();
  });

  test('rewrites POST to GET on a 302 redirect and updates builder state', async () => {
    const client = makeClient({ followRedirects: true });
    const builder = client
      .post<{ method: string; body: string }>('/api/redirect/302-post')
      .text('original-body');
    const res = await builder.send();

    expect(res.status).toBe(200);
    expect(res.body.method).toBe('GET');
    expect(res.body.body).toBe('');
    expect(res.initialURL).toBe(`${server.url}/api/redirect/302-post`);
    expect(res.requestURL).toBe(`${server.url}/api/redirect/echo-method`);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(true);
    expect(res.redirectHistory).toEqual([
      `${server.url}/api/redirect/echo-method`,
    ]);
    expect(builder.state).toBe('completed');
    expect(builder.response?.requestURL).toBe(
      `${server.url}/api/redirect/echo-method`,
    );
  });

  test('response observers receive the final redirected request URL', async () => {
    const client = makeClient({ followRedirects: true });
    const seenUrls: string[] = [];

    client.addResponseObserver((_res, req) => {
      seenUrls.push(req.requestURL);
    });

    await client.get('/api/redirect/301').send();
    expect(seenUrls).toEqual([`${server.url}/api/test`]);
  });

  test('response observer with phases redirect sees each redirect HTTP response', async () => {
    const client = makeClient({ followRedirects: true });
    const snapshots: Array<{
      status: number;
      hop: number;
      from: string;
      to: string;
    }> = [];

    client.addResponseObserver(
      (res, _req, phase) => {
        if (phase.type === 'redirect') {
          snapshots.push({
            status: res.status,
            hop: phase.hop,
            from: phase.from,
            to: phase.to,
          });
        }
      },
      { phases: ['redirect'] },
    );

    const res = await client.get('/api/redirect/301').send();

    expect(res.status).toBe(200);
    expect(snapshots).toEqual([
      {
        status: 301,
        hop: 1,
        from: `${server.url}/api/redirect/301`,
        to: `${server.url}/api/test`,
      },
    ]);
  });

  test('response observer with phases redirect fires once per hop in a chain', async () => {
    const base = 'https://example.com';
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === `${base}/a`) {
          return Promise.resolve({
            status: 301,
            headers: { location: `${base}/b` },
            body: null,
          });
        }

        if (request.requestURL === `${base}/b`) {
          return Promise.resolve({
            status: 302,
            headers: { location: '/c' },
            body: null,
          });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const hops: number[] = [];

    client.addResponseObserver(
      (_res, _req, phase) => {
        if (phase.type === 'redirect') {
          hops.push(phase.hop);
        }
      },
      { phases: ['redirect'] },
    );

    await client.get(`${base}/a`).send();

    expect(hops).toEqual([1, 2]);
  });

  test('single response observer with retry+redirect phases fires once per event not per phase', async () => {
    let targetCalls = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://example.com/a') {
          return Promise.resolve({
            status: 301,
            headers: { location: 'https://example.com/b' },
            body: null,
          });
        }

        targetCalls++;
        if (targetCalls < 2) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const phaseTypes: string[] = [];

    // One registration; `phases` is OR — same callback runs for each matching event
    // (here: redirect response, then retryable 503), not for `final`.
    client.addResponseObserver(
      (_res, _req, phase) => {
        phaseTypes.push(phase.type);
      },
      { phases: ['retry', 'redirect'] },
    );

    await client
      .get('https://example.com/a')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .send();

    expect(phaseTypes).toEqual(['redirect', 'retry']);
  });

  test('retry-phase response observer during redirect includes redirect hop info', async () => {
    let targetCalls = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://example.com/a') {
          return Promise.resolve({
            status: 301,
            headers: { location: 'https://example.com/b' },
            body: null,
          });
        }
        targetCalls++;
        if (targetCalls < 2) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const retryPhases: Array<{ redirect?: RedirectHopInfo }> = [];

    client.addResponseObserver(
      (_res, _req, phase) => {
        if (phase.type === 'retry') {
          retryPhases.push(
            phase.redirect !== undefined ? { redirect: phase.redirect } : {},
          );
        }
      },
      { phases: ['retry'] },
    );

    await client
      .get('https://example.com/a')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .send();

    expect(retryPhases).toEqual([
      {
        redirect: {
          hop: 1,
          from: 'https://example.com/a',
          to: 'https://example.com/b',
          statusCode: 301,
        },
      },
    ]);
  });

  test('redirect hop policy retry runs retry-phase request interceptors when redirect set', async () => {
    let targetCalls = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === 'https://example.com/a') {
          return Promise.resolve({
            status: 301,
            headers: { location: 'https://example.com/b' },
            body: null,
          });
        }
        targetCalls++;
        if (targetCalls < 2) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }
        expect(request.headers['x-retry-redirect']).toBe('1');
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const redirectHopSeen: number[] = [];

    client.addRequestInterceptor(
      (req, phase) => {
        if (phase.type === 'retry' && phase.redirect !== undefined) {
          redirectHopSeen.push(phase.redirect.hop);

          return {
            ...req,
            headers: {
              ...req.headers,
              'x-retry-redirect': String(phase.redirect.hop),
            },
          };
        }
        return req;
      },
      { phases: ['retry'] },
    );

    await client
      .get('https://example.com/a')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .send();

    expect(redirectHopSeen).toEqual([1]);
  });

  test('redirect follow-up respects timeout and returns a timeout response', async () => {
    const client = makeClient({ followRedirects: true });
    const builder = client.get('/api/redirect/302-slow').timeout(100);
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isTimeout).toBe(true);
    expect(res.isCanceled).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('timeout');
    expect(res.initialURL).toBe(`${server.url}/api/redirect/302-slow`);
    expect(res.requestURL).toBe(`${server.url}/api/slow`);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(true);
    expect(res.redirectHistory).toEqual([`${server.url}/api/slow`]);
  });

  test('redirect progress callbacks inject redirect attempt and hop metadata', async () => {
    const uploadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
      attemptNumber: number;
      hopNumber?: number;
    }> = [];
    const downloadEvents: Array<{
      loaded: number;
      total: number;
      progress: number;
      attemptNumber: number;
      hopNumber?: number;
    }> = [];
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount === 1) {
          return Promise.resolve({
            status: 301,
            headers: { location: 'https://example.com/redirected' },
            body: null,
          });
        }

        request.onUploadProgress?.({
          loaded: 2,
          total: 4,
          progress: 0.5,
        });
        request.onDownloadProgress?.({
          loaded: 6,
          total: 8,
          progress: 0.75,
        });

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const res = await client
      .get('https://example.com/start')
      .onUploadProgress((event) => uploadEvents.push(event))
      .onDownloadProgress((event) => downloadEvents.push(event))
      .send<{ ok: boolean }>();

    expect(res.status).toBe(200);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(true);
    expect(uploadEvents).toEqual([
      { loaded: 2, total: 4, progress: 0.5, attemptNumber: 2, hopNumber: 1 },
    ]);
    expect(downloadEvents).toEqual([
      {
        loaded: 6,
        total: 8,
        progress: 0.75,
        attemptNumber: 2,
        hopNumber: 1,
      },
    ]);
  });

  test("a redirect not followed reports the URL that would have been followed, a custom adapter's Location read as the text it is", async () => {
    // A custom adapter hands over text: `Ã©` here names those two characters, not the
    // UTF-8 of `é`, which would be `/caf%C3%A9`, another URL.
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          headers: { location: '/caf\u00c3\u00a9' },
          body: null,
        }),
    };
    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(() => ({ cancel: true }), {
      phases: ['redirect'],
    });

    const response = await client.get('https://a.test/start').send();

    expect(response.isCanceled).toBe(true);
    expect(response.redirectHistory).toEqual([
      'https://a.test/caf%C3%83%C2%A9',
    ]);
    expect(response.detectedRedirectURL).toBe('https://a.test/caf%C3%83%C2%A9');
  });

  test('returns redirect_loop when maxRedirects is exceeded', async () => {
    const client = makeClient({ followRedirects: true, maxRedirects: 1 });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('/api/redirect/loop-a');
    const res = await builder.send();

    expect(res.status).toBe(0);
    // The server answered every hop: not a network error, as for redirect_disabled.
    expect(res.isNetworkError).toBe(false);
    expect(res.isCanceled).toBe(false);
    expect(res.isTimeout).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(res.initialURL).toBe(`${server.url}/api/redirect/loop-a`);
    expect(res.requestURL).toBe(`${server.url}/api/redirect/loop-b`);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(true);
    expect(res.redirectHistory).toEqual([`${server.url}/api/redirect/loop-b`]);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('redirect_loop');
    expect(builder.error?.message).toBe('Redirect limit exceeded');
    expect(builder.error?.initialURL).toBe(`${server.url}/api/redirect/loop-a`);
    expect(builder.error?.requestURL).toBe(`${server.url}/api/redirect/loop-b`);
    expect(builder.error?.wasRedirectDetected).toBe(true);
    expect(builder.error?.wasRedirectFollowed).toBe(true);
    expect(builder.error?.redirectHistory).toEqual([
      `${server.url}/api/redirect/loop-b`,
    ]);
    expect(errorCodes).toEqual(['redirect_loop']);
  });

  test('does not follow a 3xx whose body failed after headers arrived', async () => {
    const requestedPaths: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        requestedPaths.push(new URL(request.requestURL).pathname);

        if (requestedPaths.length === 1) {
          return Promise.resolve({
            status: 302,
            wasRedirectDetected: true,
            detectedRedirectURL: 'https://example.com/next',
            headers: { location: '/next' },
            body: null,
            isStreamError: true,
            streamErrorCode: 'stream_response_error',
            errorCause: new Error('terminated'),
          });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });

    const builder = client.get('/start');
    const res = await builder.send();

    // The healthy destination must never be reached — following it would have
    // resolved a terminal stream failure as a 200.
    expect(requestedPaths).toEqual(['/start']);
    expect(res.status).toBe(302);
    expect(res.isStreamError).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(res.wasRedirectFollowed).toBe(false);
    // The Location header survived the truncation, so the target is still reported.
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.detectedRedirectURL).toBe('https://example.com/next');
    expect(builder.error?.code).toBe('stream_response_error');
  });

  test('keeps isTimeout on a 3xx truncated by a per-attempt timeout', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: async (request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount === 1) {
          // Headers arrived, then the attempt signal fired mid-body — the shape
          // adapters hand back for a timeout that strikes during the body read.
          await new Promise<void>((resolve) => {
            request.signal?.addEventListener('abort', () => {
              resolve();
            });
          });

          const error = new Error('Request aborted during response streaming');
          error.name = 'AbortError';

          throw Object.assign(error, {
            [RESPONSE_STREAM_ABORT_FLAG]: true,
            [STREAM_ABORT_STATUS_KEY]: 302,
            [STREAM_ABORT_HEADERS_KEY]: { location: '/next' },
          });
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
      baseURL: 'https://example.com',
      followRedirects: true,
      timeout: 25,
    });

    const builder = client.get('/start');
    const res = await builder.send();

    expect(callCount).toBe(1);
    expect(res.status).toBe(302);
    expect(res.isStreamError).toBe(true);
    // The whole point: a followed hop would have reported its own isTimeout.
    expect(res.isTimeout).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(res.wasRedirectFollowed).toBe(false);
    // Nothing follows the hop any more, so the rebuilt response is the only
    // thing left that can say where it pointed. The client resolves it from the
    // headers the adapter tagged onto the throw.
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.detectedRedirectURL).toBe('https://example.com/next');
    expect(builder.error?.code).toBe('stream_response_error');
  });

  test('reports the redirect target of a truncated 3xx when following is off', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: async (request: AdapterRequest): Promise<AdapterResponse> => {
        await new Promise<void>((resolve) => {
          request.signal?.addEventListener('abort', () => {
            resolve();
          });
        });

        const error = new Error('Request aborted during response streaming');
        error.name = 'AbortError';

        throw Object.assign(error, {
          [RESPONSE_STREAM_ABORT_FLAG]: true,
          [STREAM_ABORT_STATUS_KEY]: 302,
          [STREAM_ABORT_HEADERS_KEY]: { location: '/next' },
        });
      },
    };

    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: false,
      timeout: 25,
    });

    const builder = client.get('/start');
    const res = await builder.send();

    // redirect_disabled hardcodes wasRedirectDetected, so without the resolved
    // target this branch reported "there was a redirect" and no destination.
    expect(builder.error?.code).toBe('redirect_disabled');
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.detectedRedirectURL).toBe('https://example.com/next');

    // Deliberate, and worth pinning because it surprises: a timeout DID fire
    // mid-body, and the identical failure with following enabled reports
    // isTimeout: true and code 'stream_response_error'. Here the timeout is
    // incidental — the request ends at the redirect either way — so the code
    // stays 'redirect_disabled'. Reporting the timeout instead would make the
    // classification depend on whether the body happened to finish.
    expect(res.isTimeout).toBe(false);

    // Same reason the status is synthetic: every disabled redirect reports
    // status 0 and no stream error, intact ones included.
    expect(res.status).toBe(0);
    expect(res.isStreamError).toBe(false);
  });

  test('still reports redirect_disabled for a truncated 3xx when following is off', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          wasRedirectDetected: true,
          detectedRedirectURL: 'https://example.com/next',
          headers: { location: '/next' },
          body: null,
          isStreamError: true,
          streamErrorCode: 'stream_response_error',
          errorCause: new Error('terminated'),
        }),
    };

    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: false,
    });

    const builder = client.get('/start');
    const res = await builder.send();

    // That branch follows nothing, so it reports a truncated 3xx exactly as it
    // reports an intact one.
    expect(builder.error?.code).toBe('redirect_disabled');
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.detectedRedirectURL).toBe('https://example.com/next');
  });
});

describe('HTTPClient — sub-clients', () => {
  test('exposes client IDs and adapter types on root and sub-clients', () => {
    const rootAdapter: HTTPAdapter = {
      getType: () => 'mock',
      send: () =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };
    const subAdapter: HTTPAdapter = {
      getType: () => 'fetch',
      send: () =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };
    const root = new HTTPClient({ adapter: rootAdapter });
    const sub = root.createSubClient({ adapter: subAdapter });

    expect(root.clientID).toEqual(expect.any(String));
    expect(sub.clientID).toEqual(expect.any(String));
    expect(sub.clientID).not.toBe(root.clientID);
    expect(root.adapterType).toBe('mock');
    expect(sub.adapterType).toBe('fetch');
  });

  test('sub-client defaultHeaders override inherited headers by default', () => {
    const root = new InspectableHTTPClient({
      defaultHeaders: { 'x-root': 'yes', authorization: 'root-token' },
    });

    const subConfig = root.buildSubConfig({
      defaultHeaders: { 'x-sub': 'yes', authorization: 'sub-token' },
    });

    expect(subConfig.defaultHeaders).toEqual({
      'x-sub': 'yes',
      authorization: 'sub-token',
    });
  });

  test('sub-client defaultHeaders can be merged explicitly', () => {
    const root = new InspectableHTTPClient({
      defaultHeaders: { 'x-root': 'yes', authorization: 'root-token' },
    });

    const subConfig = root.buildSubConfig({
      defaultHeaders: { 'x-sub': 'yes', authorization: 'sub-token' },
      defaultHeadersStrategy: 'merge',
    });

    expect(subConfig.defaultHeaders).toEqual({
      'x-root': 'yes',
      'x-sub': 'yes',
      authorization: 'sub-token',
    });
  });

  test('sub-client cookieJar inherits by default', () => {
    const jar = new CookieJar();
    const root = new InspectableHTTPClient({ cookieJar: jar });

    const subConfig = root.buildSubConfig();

    expect(subConfig.cookieJar).toBe(jar);
  });

  test('sub-client cookieJar can be explicitly disabled with null', () => {
    const jar = new CookieJar();
    const root = new InspectableHTTPClient({ cookieJar: jar });

    const subConfig = root.buildSubConfig({ cookieJar: null });

    expect(subConfig.cookieJar).toBeNull();
  });

  test('sub-client inherits baseURL and headers', async () => {
    const root = makeClient({ defaultHeaders: { 'x-root': 'yes' } });
    const sub = root.createSubClient({ defaultHeaders: { 'x-sub': 'yes' } });

    const res = await sub
      .get('/api/test')
      .send<{ headers: Record<string, string> }>();

    expect(res.body.headers['x-sub']).toBe('yes');
    // Note: sub-client defaultHeaders override root's for same key
  });

  test('sub-client parent interceptors run before sub-client interceptors', async () => {
    const root = makeClient();
    const order: string[] = [];

    root.addRequestInterceptor((req) => {
      order.push('root');
      return req;
    });

    const sub = root.createSubClient();
    sub.addRequestInterceptor((req) => {
      order.push('sub');
      return req;
    });

    await sub.get('/api/test').send();
    expect(order).toEqual(['root', 'sub']);
  });

  test('sub-client parent response observers run before sub-client observers', async () => {
    const root = makeClient();
    const order: string[] = [];

    root.addResponseObserver(() => {
      order.push('root');
    });

    const sub = root.createSubClient();
    sub.addResponseObserver(() => {
      order.push('sub');
    });

    await sub.get('/api/test').send();
    expect(order).toEqual(['root', 'sub']);
  });

  test('sub-client parent error observers run before sub-client observers', async () => {
    const root = new HTTPClient({
      adapter: {
        getType: () => 'mock',
        send: () => Promise.reject(new Error('transport down')),
      },
    });
    const order: string[] = [];

    root.addErrorObserver(() => {
      order.push('root');
    });

    const sub = root.createSubClient();
    sub.addErrorObserver(() => {
      order.push('sub');
    });

    await sub.get('http://api.test').send();
    expect(order).toEqual(['root', 'sub']);
  });

  test('a sub-client callback registered by a parent callback mid-dispatch waits for the next dispatch', async () => {
    let isFailing = false;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: () =>
        isFailing
          ? Promise.reject(new Error('transport down'))
          : Promise.resolve({ status: 200, headers: {}, body: null }),
    };
    const root = new HTTPClient({ adapter });
    const sub = root.createSubClient();
    const calls: string[] = [];
    const registered = new Set<string>();

    // Each parent callback yields before registering on the sub-client, so a
    // sub-client list copied only once the parent chain finished would include it.
    root.addRequestInterceptor(async (request) => {
      if (!registered.has('interceptor')) {
        registered.add('interceptor');
        await Promise.resolve();
        sub.addRequestInterceptor((subRequest) => {
          calls.push('interceptor');
          return subRequest;
        });
      }
      return request;
    });
    root.addResponseObserver(async () => {
      if (!registered.has('response')) {
        registered.add('response');
        await Promise.resolve();
        sub.addResponseObserver(() => {
          calls.push('response');
        });
      }
    });
    root.addErrorObserver(async () => {
      if (!registered.has('error')) {
        registered.add('error');
        await Promise.resolve();
        sub.addErrorObserver(() => {
          calls.push('error');
        });
      }
    });

    await sub.get('https://example.com/').send();
    expect(calls).toEqual([]);

    isFailing = true;
    await sub.get('https://example.com/').send();
    // The interceptor applies from this dispatch on; the error observer was
    // registered by this dispatch's own parent error observer.
    expect(calls).toEqual(['interceptor']);

    calls.length = 0;
    await sub.get('https://example.com/').send();
    expect(calls).toEqual(['interceptor', 'error']);

    calls.length = 0;
    isFailing = false;
    await sub.get('https://example.com/').send();
    expect(calls).toEqual(['interceptor', 'response']);
  });

  test('sub-client does not expose createSubClient()', () => {
    const root = makeClient();
    const sub = root.createSubClient();
    expect('createSubClient' in sub).toBe(false);
  });

  test('sub-client can use a different adapter', async () => {
    let didUseRootAdapter = false;
    let didUseSubAdapter = false;

    const rootAdapter: HTTPAdapter = {
      getType: () => 'mock',
      send: () => {
        didUseRootAdapter = true;

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"source":"root"}'),
        });
      },
    };
    const subAdapter: HTTPAdapter = {
      getType: () => 'mock',
      send: () => {
        didUseSubAdapter = true;

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"source":"sub"}'),
        });
      },
    };
    const root = new HTTPClient({ adapter: rootAdapter });
    const sub = root.createSubClient({ adapter: subAdapter });

    const [rootRes, subRes] = await Promise.all([
      root.get('https://example.com/root').send<{ source: string }>(),
      sub.get('https://example.com/sub').send<{ source: string }>(),
    ]);

    expect(didUseRootAdapter).toBe(true);
    expect(didUseSubAdapter).toBe(true);
    expect(rootRes.body.source).toBe('root');
    expect(subRes.body.source).toBe('sub');
  });

  test('sub-client rejects browser-incompatible adapter overrides', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {};

    const root = new HTTPClient();
    const nodeAdapter: HTTPAdapter = {
      getType: () => 'node',
      send: () =>
        Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        }),
    };

    expect(() => root.createSubClient({ adapter: nodeAdapter })).toThrow(
      /Node adapter is not supported in browser environments/i,
    );
  });

  test('cancelAll() on sub-client cancels parent requests too', async () => {
    const root = makeClient();
    const sub = root.createSubClient();

    const rootReq = root.get('/api/slow').send();
    setTimeout(() => sub.cancelAll(), 10);

    const res = await rootReq;
    expect(res.isCanceled).toBe(true);
    expect(res.isFailed).toBe(true);
  });

  test('cancelOwn() only cancels own requests', async () => {
    const root = makeClient();
    const sub = root.createSubClient();

    const rootReq = root.get('/api/slow').send();
    const subReq = sub.get('/api/slow').send();

    setTimeout(() => sub.cancelOwn(), 10);

    const [rootRes, subRes] = await Promise.all([rootReq, subReq]);
    expect(subRes.isCanceled).toBe(true);
    expect(subRes.isFailed).toBe(true);
    // root request continues (or completes normally)
    expect(rootRes.isCanceled).toBe(false);
  });

  test('cancelOwnWithLabel() cancels only own requests with that label', async () => {
    const root = makeClient();
    const sub = root.createSubClient();

    const rootLabeled = root.get('/api/slow').label('target').send();
    const subLabeled = sub.get('/api/slow').label('target').send();
    const subOther = sub.get('/api/slow').label('other').send();

    setTimeout(() => sub.cancelOwnWithLabel('target'), 10);

    const [rootRes, subLabeledRes, subOtherRes] = await Promise.all([
      rootLabeled,
      subLabeled,
      subOther,
    ]);

    expect(subLabeledRes.isCanceled).toBe(true);
    expect(subLabeledRes.isFailed).toBe(true);
    expect(rootRes.isCanceled).toBe(false);
    expect(subOtherRes.isCanceled).toBe(false);
  });
});

describe('HTTPClient — listRequests', () => {
  test.each([
    ['completed', 'addResponseObserver'],
    ['failed', 'addErrorObserver'],
  ] as const)(
    'a %s request is released before a final observer that never settles',
    async (state, addObserver) => {
      const adapter = new MockAdapter();
      adapter.routes.get('/x', () =>
        state === 'failed'
          ? { status: 0, transportError: true }
          : { status: 200 },
      );
      const client = new HTTPClient({
        adapter,
        baseURL: 'http://api.test',
      });
      const { signal } = new AbortController();
      const removeSpy = spyOn(signal, 'removeEventListener');
      const listedInObserver: number[] = [];
      const releasesInObserver: number[] = [];

      let enter = (): void => {};
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      client[addObserver](
        () => {
          listedInObserver.push(client.listRequests().count);
          releasesInObserver.push(removeSpy.mock.calls.length);
          enter();
          return new Promise<void>(() => {});
        },
        { phases: ['final'] },
      );

      // The composition that listens to the caller's signal itself, whose listeners are
      // the ones a long-lived signal would keep.
      const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
        AbortSignal,
        'any',
      );
      Object.defineProperty(AbortSignal, 'any', {
        value: undefined,
        configurable: true,
      });

      try {
        const builder = client.get('/x').signal(signal).retryPolicy(null);
        void builder.send();
        await entered;

        expect(listedInObserver).toEqual([0]);
        expect(releasesInObserver[0]).toBeGreaterThan(0);
        expect(client.cancelAll()).toBe(0);
        expect(builder.cancel()).toBe('already_settled');
      } finally {
        if (originalAnyDescriptor) {
          Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
        }
      }
    },
  );

  /**
   * An adapter that answers at once while its upload is still going out: the upload ends
   * only when the attempt's signal aborts. Run with `AbortSignal.any` removed, so the
   * client composes the caller's signal by listening to it.
   */
  async function withRunningUpload(
    run: (
      client: HTTPClient,
      state: { adapterSignal?: AbortSignal },
    ) => Promise<void>,
  ): Promise<void> {
    const state: { adapterSignal?: AbortSignal } = {};
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest) => {
        const { signal } = request;
        state.adapterSignal = signal;
        const requestBodySettled = new Promise<Error | undefined>((resolve) => {
          signal?.addEventListener(
            'abort',
            () => resolve(new Error('upload aborted')),
            { once: true },
          );
        });
        return Promise.resolve<AdapterResponse>({
          status: 200,
          headers: {},
          body: null,
          requestBodySettled,
        });
      },
    };
    const originalAnyDescriptor = Object.getOwnPropertyDescriptor(
      AbortSignal,
      'any',
    );
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
    });

    try {
      await run(new HTTPClient({ adapter }), state);
    } finally {
      if (originalAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', originalAnyDescriptor);
      }
    }
  }

  test("a caller's abort from a final observer that never settles still reaches an upload that is running, and the listeners go once it settles", async () => {
    await withRunningUpload(async (client, state) => {
      const controller = new AbortController();
      const removeSpy = spyOn(controller.signal, 'removeEventListener');
      const seen: { releases: number; isAdapterAborted?: boolean }[] = [];
      let upload: Promise<Error | undefined> | undefined;

      let enter = (): void => {};
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      client.addResponseObserver(
        (response) => {
          const releases = removeSpy.mock.calls.length;
          controller.abort();
          seen.push({
            releases,
            isAdapterAborted: state.adapterSignal?.aborted,
          });
          upload = response.requestBodySettled;
          enter();
          return new Promise<void>(() => {});
        },
        { phases: ['final'] },
      );

      void client
        .post('https://example.com/upload')
        .signal(controller.signal)
        .json({ value: 1 })
        .retryPolicy(null)
        .send();
      await entered;

      expect(seen).toEqual([{ releases: 0, isAdapterAborted: true }]);
      expect((await upload)?.message).toContain('upload aborted');
      // A turn for the release that follows the upload's settling.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(removeSpy.mock.calls.length).toBeGreaterThan(0);
    });
  });

  test("a caller's abort after send() answers still reaches an upload that is running", async () => {
    await withRunningUpload(async (client, state) => {
      const controller = new AbortController();
      const removeSpy = spyOn(controller.signal, 'removeEventListener');

      const response = await client
        .post('https://example.com/upload')
        .signal(controller.signal)
        .json({ value: 1 })
        .retryPolicy(null)
        .send();

      expect(response.status).toBe(200);
      expect(removeSpy.mock.calls.length).toBe(0);
      controller.abort();
      expect(state.adapterSignal?.aborted).toBe(true);
      expect((await response.requestBodySettled)?.message).toContain(
        'upload aborted',
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(removeSpy.mock.calls.length).toBeGreaterThan(0);
    });
  });

  test('listRequests() defaults to own scope', async () => {
    const root = makeClient();
    const sub = root.createSubClient();

    const rootReq = root.get('/api/slow').label('root-req').send();
    const subReq = sub.get('/api/slow').label('sub-req').send();

    await new Promise((r) => setTimeout(r, 5));

    expect(root.listRequests().requests.map((r) => r.label)).toEqual([
      'root-req',
    ]);
    expect(sub.listRequests().requests.map((r) => r.label)).toEqual([
      'sub-req',
    ]);

    await Promise.all([rootReq, subReq]);
  });

  test('listRequests({ scope: "all" }) returns all clients', async () => {
    const root = makeClient();
    const sub = root.createSubClient();

    const rootReq = root.get('/api/slow').send();
    const subReq = sub.get('/api/slow').send();

    await new Promise((r) => setTimeout(r, 5));

    expect(root.listRequests({ scope: 'all' }).count).toBe(2);
    expect(
      root
        .listRequests({ scope: 'all' })
        .requests.map((request) => request.clientID)
        .sort(),
    ).toEqual([root.clientID, sub.clientID].sort());

    await Promise.all([rootReq, subReq]);
  });

  test('listRequests({ label }) filters by label', async () => {
    const client = makeClient();

    const a = client.get('/api/slow').label('keep').send();
    const b = client.get('/api/slow').label('drop').send();

    await new Promise((r) => setTimeout(r, 5));

    const result = client.listRequests({ label: 'keep' });
    expect(result.count).toBe(1);
    expect(result.requests[0]?.label).toBe('keep');

    await Promise.all([a, b]);
  });

  test('listRequests() reflects waiting_for_retry while backoff is pending', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> => {
        callCount++;

        if (callCount === 1) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const builder = client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 50 });

    const pending = builder.send();

    await new Promise((r) => setTimeout(r, 10));

    const result = client.listRequests();
    expect(builder.state).toBe('waiting_for_retry');
    expect(result.count).toBe(1);
    expect(result.requests[0]?.state).toBe('waiting_for_retry');

    await pending;
  });

  test('count matches requests array length', async () => {
    const client = makeClient();

    const a = client.get('/api/slow').send();
    const b = client.get('/api/slow').send();

    await new Promise((r) => setTimeout(r, 5));

    const result = client.listRequests();
    expect(result.count).toBe(result.requests.length);
    expect(result.count).toBe(2);

    await Promise.all([a, b]);
  });
});

describe('HTTPClient — options shorthand', () => {
  test('get with params option', async () => {
    const client = makeClient();
    const res = await client
      .get('/api/query', { params: { foo: 'bar', num: 42 } })
      .send<{ params: Record<string, string> }>();
    expect(res.body.params.foo).toBe('bar');
    expect(res.body.params.num).toBe('42');
  });

  test('get with headers option', async () => {
    const client = makeClient();
    const res = await client
      .get('/api/test', { headers: { 'x-shorthand': 'yes' } })
      .send<{ headers: Record<string, string> }>();
    expect(res.body.headers['x-shorthand']).toBe('yes');
  });

  test('post with body option', async () => {
    const client = makeClient();
    const res = await client
      .post('/api/users', { body: { name: 'Alice' } })
      .send<{ created: boolean }>();
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(true);
  });

  test('get with timeout option', async () => {
    const client = makeClient();
    const res = await client.get('/api/slow', { timeout: 100 }).send();
    expect(res.isTimeout).toBe(true);
    expect(res.isFailed).toBe(true);
  });

  test('options and fluent chain can be mixed', async () => {
    const client = makeClient();
    const res = await client
      .get('/api/query', { params: { foo: 'bar' } })
      .headers({ 'x-extra': 'yes' })
      .send<{ params: Record<string, string> }>();
    expect(res.body.params.foo).toBe('bar');
  });
});

describe('HTTPClient — disable/enable', () => {
  test('disabled client throws on .send()', async () => {
    const client = makeClient();
    client.disable();

    const rejection = await client
      .get('/api/test')
      .send()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toMatch(/disabled/);
    client.enable();
  });

  test('disabled parent causes sub-client to throw', async () => {
    const root = makeClient();
    const sub = root.createSubClient();
    root.disable();

    const rejection = await sub
      .get('/api/test')
      .send()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toMatch(/disabled/);
    root.enable();
  });
});

describe('HTTPClient — builder state', () => {
  test('builder state transitions: pending → sending → completed', async () => {
    const client = makeClient();
    const builder = client.get('/api/test');

    expect(builder.state).toBe('pending');

    const promise = builder.send();
    // State should be 'sending' while in-flight (best-effort check)

    await promise;
    expect(builder.state).toBe('completed');
  });

  test('calling .send() twice throws', async () => {
    const client = makeClient();
    const builder = client.get('/api/test');
    await builder.send();

    expect(() => builder.send()).toThrow(/once/);
  });

  test('builder.requestID is available before send()', () => {
    const client = makeClient();
    const builder = client.get('/api/test');

    expect(typeof builder.requestID).toBe('string');
    expect(builder.requestID.length).toBeGreaterThan(0);
  });

  test('builder.requestID matches response.requestID after send()', async () => {
    const client = makeClient();
    const builder = client.get('/api/test');
    const idBeforeSend = builder.requestID;
    const res = await builder.send();

    expect(builder.requestID).toBe(idBeforeSend);
    expect(res.requestID).toBe(idBeforeSend);
  });

  test('startedAt is set after send()', async () => {
    const before = Date.now();
    const client = makeClient();
    const builder = client.get('/api/test');
    await builder.send();
    const after = Date.now();

    expect(builder.startedAt).toBeGreaterThanOrEqual(before);
    expect(builder.startedAt).toBeLessThanOrEqual(after);
  });

  test('elapsedMS is non-null after send()', async () => {
    const client = makeClient();
    const builder = client.get('/api/test');
    await builder.send();

    expect(builder.elapsedMS).toBeGreaterThanOrEqual(0);
  });

  test('startedAt and elapsedMS are null before send()', () => {
    const client = makeClient();
    const builder = client.get('/api/test');

    expect(builder.startedAt).toBeNull();
    expect(builder.elapsedMS).toBeNull();
  });

  test('state transitions through waiting_for_retry during retries', async () => {
    const states: string[] = [];
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount < 3) {
          return Promise.resolve({
            status: 503,
            headers: {},
            body: null,
          });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const builder = client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .onAttemptEnd(() => states.push(builder.state));

    await builder.send();

    expect(states[0]).toBe('waiting_for_retry');
    expect(states[1]).toBe('waiting_for_retry');
    expect(builder.state).toBe('completed');
  });

  test('elapsedMS includes retry wait time', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount < 2) {
          return Promise.resolve({
            status: 503,
            headers: {},
            body: null,
          });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const builder = client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 50 });

    await builder.send();

    // A few ms of slack: `elapsedMS` is whole `Date.now()` milliseconds, the delay is
    // measured on the monotonic clock, and a timer may fire a millisecond early - a 50 ms
    // wait has shown up as 49 ms elapsed. Without the wait it would be about 0.
    expect(builder.elapsedMS).toBeGreaterThanOrEqual(45);
  });

  test('cancel during retry delay resolves immediately', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 503,
          headers: {},
          body: null,
        }),
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const builder = client
      .get('https://example.com/always-503')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 5000 })
      .onAttemptEnd((e) => {
        if (e.willRetry) {
          builder.cancel();
        }
      });

    // Held for the delay, the answer would come after this timer: it is set before the
    // delay's own, and timers run in the order they come due.
    const res = await Promise.race([
      builder.send(),
      raceSentinel(5000, 'held for the delay'),
    ]);

    expect(res).not.toBe('held for the delay');
    expect(res !== 'held for the delay' && res.isCanceled).toBe(true);
    expect(res !== 'held for the delay' && res.isFailed).toBe(true);
  }, 10_000);

  test('cancel during retry delay keeps requestBodySettled from the retried response', async () => {
    // The resolved-response retry path nulled `adapterResponse` on a cancel during the
    // backoff and carried no upload promise of its own, so the hop loop had nowhere to
    // read it: a bodied `POST` early-acked with a `503` and canceled while waiting to
    // retry answered `undefined` - the documented "the body went out" - for an upload the
    // adapter had torn down. The throw path already carried it; this is the other half.
    const uploadFailure = new Error('upload torn down');

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 503,
          headers: {},
          body: null,
          requestBodySettled: Promise.resolve(uploadFailure),
        }),
    };

    const client = new HTTPClient({ adapter });
    // `PUT`, not `POST`: a non-idempotent method is never replayed on a real response,
    // so a `POST` would not have entered the retry wait at all.
    const builder = client
      .put('https://example.com/always-503')
      .json({ payload: 'x' })
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 5000 })
      .onAttemptEnd((e) => {
        if (e.willRetry) {
          builder.cancel();
        }
      });

    const res = await builder.send();

    expect(res.isCanceled).toBe(true);
    expect(res.requestBodySettled).toBeDefined();
    expect((await res.requestBodySettled)?.cause).toBe(uploadFailure);
  });

  for (const outcome of ['response', 'throw'] as const) {
    for (const isCompleted of [true, false]) {
      test(`${outcome} retry after long backoff ${isCompleted ? 'accepts a completed upload' : 'times out a stalled upload'}`, async () => {
        let attempts = 0;
        const signals: AbortSignal[] = [];
        const reports: ErrorEvent[] = [];
        const onGlobalError = (event: Event): void => {
          reports.push(event as ErrorEvent);
          event.preventDefault();
        };
        const upload = isCompleted
          ? Promise.resolve(undefined)
          : new Promise<Error | undefined>(() => {});
        const adapter: HTTPAdapter = {
          getType: () => 'node',
          send: (request: AdapterRequest): Promise<AdapterResponse> => {
            attempts++;
            if (request.signal) {
              signals.push(request.signal);
            }
            if (attempts > 1) {
              return Promise.resolve({ status: 200, headers: {}, body: null });
            }
            if (outcome === 'throw') {
              return Promise.reject(
                Object.assign(new Error('connection closed'), {
                  [REQUEST_BODY_SETTLED_KEY]: upload,
                }),
              );
            }
            return Promise.resolve({
              status: 503,
              headers: {},
              body: null,
              requestBodySettled: upload,
            });
          },
        };

        globalThis.addEventListener('error', onGlobalError);
        try {
          // Backoff outlasts the stall window even though send() answers immediately.
          const response = await new HTTPClient({
            adapter,
            timeout: 20,
            retryPolicy: {
              strategy: 'fixed',
              maxRetryAttempts: 1,
              delayMS: 60,
            },
          })
            .put('https://example.com/upload')
            .json({ a: 1 })
            .send();

          expect(attempts).toBe(isCompleted ? 2 : 1);
          expect(response.status).toBe(isCompleted ? 200 : 0);
          expect(response.isTimeout).toBe(!isCompleted);
          expect(response.isCanceled).toBe(false);
          expect(signals[0]?.aborted).toBe(!isCompleted);
          expect(reports).toHaveLength(isCompleted ? 0 : 1);
        } finally {
          globalThis.removeEventListener('error', onGlobalError);
        }
      });
    }
  }

  test("a retry waits for the previous attempt's upload to settle first", async () => {
    // The redirect loop waits on `requestBodySettled` before the next hop; the retry
    // loop did not. `NodeAdapter.send()` resolves when the response is consumed, so an
    // early `503` to a bodied `PUT` arrives with the writer still running, the backoff
    // elapsed, and attempt two was dispatched beside attempt one's upload - the same
    // double-send the redirect wait exists to prevent.
    let settledAt = 0;
    let secondAttemptStartedAt = 0;
    let attempt = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        attempt++;

        if (attempt === 1) {
          return Promise.resolve({
            status: 503,
            headers: {},
            body: null,
            requestBodySettled: new Promise((resolve) => {
              setTimeout(() => {
                settledAt = Date.now();
                resolve(undefined);
              }, 80);
            }),
          });
        }

        secondAttemptStartedAt = Date.now();

        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const response = await new HTTPClient({ adapter })
      .put('https://example.com/upload')
      .json({ a: 1 })
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 })
      .send();

    expect(response.status).toBe(200);
    expect(attempt).toBe(2);
    expect(settledAt).toBeGreaterThan(0);
    expect(secondAttemptStartedAt).toBeGreaterThanOrEqual(settledAt);
  });

  test("a retry after a thrown attempt waits for that attempt's upload to settle first", async () => {
    // The resolve path waits; the throw path did not, on the grounds that a hop that
    // threw has no socket left. True of `NodeAdapter`, not of a custom adapter that
    // rejects `send()` while its upload is still going out and tags the error with the
    // still-open outcome - the backoff elapsed and attempt two was dispatched beside
    // attempt one's body.
    let settledAt = 0;
    let secondAttemptStartedAt = 0;
    let attempt = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        attempt++;

        if (attempt === 1) {
          const failure = new Error('socket reset mid-upload');

          Object.assign(failure, {
            [REQUEST_BODY_SETTLED_KEY]: new Promise<Error | undefined>(
              (resolve) => {
                setTimeout(() => {
                  settledAt = Date.now();
                  resolve(failure);
                }, 80);
              },
            ),
          });

          return Promise.reject(failure);
        }

        secondAttemptStartedAt = Date.now();

        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const response = await new HTTPClient({ adapter })
      .put('https://example.com/upload')
      .json({ a: 1 })
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 })
      .send();

    expect(response.status).toBe(200);
    expect(attempt).toBe(2);
    expect(settledAt).toBeGreaterThan(0);
    expect(secondAttemptStartedAt).toBeGreaterThanOrEqual(settledAt);
  });

  test('a cancel during the throw-path retry upload wait is not held for the upload', async () => {
    const controller = new AbortController();
    let attempt = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        attempt++;

        const failure = new Error('socket reset mid-upload');

        Object.assign(failure, {
          // Never settles: the wait must end on the cancel alone.
          [REQUEST_BODY_SETTLED_KEY]: new Promise(() => {}),
        });

        return Promise.reject(failure);
      },
    };

    const builder = new HTTPClient({ adapter })
      .put('https://example.com/upload')
      .json({ a: 1 })
      .signal(controller.signal)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 })
      .onAttemptEnd((e) => {
        if (e.willRetry) {
          setTimeout(() => controller.abort('gave up'), 30);
        }
      });

    const start = Date.now();
    const res = await builder.send();

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('gave up');
    expect(attempt).toBe(1);
    expect(Date.now() - start).toBeLessThan(2000);
    expect(res.requestBodySettled).toBeDefined();
  });

  test('a cancel during the retry upload wait is not held for the upload', async () => {
    const controller = new AbortController();
    let attempt = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        attempt++;

        return Promise.resolve({
          status: 503,
          headers: {},
          body: null,
          // Never settles: the wait must end on the cancel alone.
          requestBodySettled: new Promise(() => {}),
        });
      },
    };

    const client = new HTTPClient({ adapter });
    const builder = client
      .put('https://example.com/upload')
      .json({ a: 1 })
      .signal(controller.signal)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 })
      .onAttemptEnd((e) => {
        if (e.willRetry) {
          // After the backoff, during the upload wait.
          setTimeout(() => controller.abort('gave up'), 30);
        }
      });

    const start = Date.now();
    const res = await builder.send();

    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('gave up');
    expect(attempt).toBe(1);
    expect(Date.now() - start).toBeLessThan(2000);
    // Carried off the response the attempt did get, as the cancel-during-delay exit
    // carries it.
    expect(res.requestBodySettled).toBeDefined();
  });

  test('a retry-phase interceptor cancel carries the previous upload outcome', async () => {
    // The interceptor runs at the top of the next attempt, where the previous
    // attempt's response was already out of scope, so its exit carried no upload
    // outcome: an early-acked `503` whose upload the adapter tore down reported the
    // documented "the body went out in full".
    const uploadFailure = new Error('upload torn down');

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 503,
          headers: {},
          body: null,
          requestBodySettled: Promise.resolve(uploadFailure),
        }),
    };

    const client = new HTTPClient({ adapter });

    client.addRequestInterceptor(
      () => ({ cancel: true as const, reason: 'no more retries' }),
      { phases: ['retry'] },
    );

    const res = await client
      .put('https://example.com/upload')
      .json({ a: 1 })
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .send();

    expect(res.isCanceled).toBe(true);
    expect(res.requestBodySettled).toBeDefined();
    expect((await res.requestBodySettled)?.cause).toBe(uploadFailure);
  });

  test('a retry-phase interceptor throw carries the previous upload outcome', async () => {
    const uploadFailure = new Error('upload torn down');

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 503,
          headers: {},
          body: null,
          requestBodySettled: Promise.resolve(uploadFailure),
        }),
    };

    const client = new HTTPClient({ adapter });

    client.addRequestInterceptor(
      () => {
        throw new Error('retry interceptor failed');
      },
      { phases: ['retry'] },
    );

    const res = await client
      .put('https://example.com/upload')
      .json({ a: 1 })
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .send();

    expect(res.isFailed).toBe(true);
    expect(res.requestBodySettled).toBeDefined();
    expect((await res.requestBodySettled)?.cause).toBe(uploadFailure);
  });

  test('a response with no upload outcome has no requestBodySettled property at all', async () => {
    // Absence is the documented signal for "no adapter reported an upload outcome". The
    // buffered, streamed, and failure branches of `_buildResponse` assigned the field
    // unconditionally, so a bodiless `GET` carried an own property holding `undefined`:
    // `'requestBodySettled' in response` said an outcome was reported where none was.
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        }),
    };

    const ok = await new HTTPClient({ adapter })
      .get('https://example.com/plain')
      .send();

    expect(ok.status).toBe(200);
    expect('requestBodySettled' in ok).toBe(false);

    const failing: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({ status: 0, headers: {}, body: null }),
    };

    const failed = await new HTTPClient({ adapter: failing })
      .get('https://example.com/down')
      .send();

    expect(failed.isFailed).toBe(true);
    expect('requestBodySettled' in failed).toBe(false);
  });

  test('cancel after retry delay begins resolves via the abort listener', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 503,
          headers: {},
          body: null,
        }),
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const builder = client
      .get('https://example.com/always-503')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 5000 })
      .onAttemptEnd((e) => {
        if (e.willRetry) {
          setTimeout(() => builder.cancel(), 10);
        }
      });

    // Held for the delay, the answer would come after this timer: it is set before the
    // delay's own, and timers run in the order they come due.
    const res = await Promise.race([
      builder.send(),
      raceSentinel(5000, 'held for the delay'),
    ]);

    expect(res).not.toBe('held for the delay');
    expect(res !== 'held for the delay' && res.isCanceled).toBe(true);
    expect(res !== 'held for the delay' && res.isFailed).toBe(true);
  }, 10_000);
});

describe('HTTPClient — phase-aware interceptors', () => {
  test('retry-phase interceptor injects header on retries only', async () => {
    let callCount = 0;
    const sentHeaders: Array<Record<string, string | string[]>> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;
        sentHeaders.push({ ...request.headers });

        if (callCount < 2) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    // Only runs on retry phase
    client.addRequestInterceptor(
      (req) => ({
        ...req,
        headers: { ...req.headers, 'x-retry-token': 'refreshed' },
      }),
      { phases: ['retry'] },
    );

    await client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 })
      .send();

    // First attempt (initial phase) should NOT have the header
    expect(sentHeaders[0]['x-retry-token']).toBeUndefined();
    // Second attempt (retry phase) should have it
    expect(sentHeaders[1]['x-retry-token']).toBe('refreshed');
  });

  test('retry-phase interceptor context carries correct attemptNumber and consistent requestID', async () => {
    let callCount = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> => {
        callCount++;
        if (callCount < 2) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter });
    const retryContexts: Array<{ attemptNumber: number; requestID: string }> =
      [];

    client.addRequestInterceptor(
      (req, _phase, context) => {
        retryContexts.push({
          attemptNumber: context.attemptNumber,
          requestID: context.requestID,
        });
        return req;
      },
      { phases: ['retry'] },
    );

    const builder = client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 });

    const res = await builder.send();

    expect(retryContexts).toHaveLength(1);
    expect(retryContexts[0].attemptNumber).toBe(2); // retry is always attempt >= 2
    expect(retryContexts[0].requestID).toBe(res.requestID);
    expect(retryContexts[0].requestID).toBe(builder.requestID);
  });

  test('initial-phase interceptor context carries attemptNumber: 1 and requestID matching builder', async () => {
    const client = makeClient();
    let capturedContext: RequestInterceptorContext | undefined;

    client.addRequestInterceptor((req, _phase, context) => {
      capturedContext = context;
      return req;
    }); // default phases: ['initial']

    const builder = client.get('/api/users/1');
    await builder.send();

    expect(capturedContext?.attemptNumber).toBe(1);
    expect(capturedContext?.requestID).toBe(builder.requestID);
  });

  test('retry-phase interceptor can rewrite method and body for the retried attempt', async () => {
    let callCount = 0;
    const sentRequests: AdapterRequest[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;
        sentRequests.push(request);

        if (callCount === 1) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(
      (req) => ({
        ...req,
        method: 'POST',
        body: 'retry-body',
      }),
      { phases: ['retry'] },
    );

    await client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 10 })
      .send();

    expect(sentRequests).toHaveLength(2);
    expect(sentRequests[0]?.method).toBe('GET');
    expect(sentRequests[1]?.method).toBe('POST');
    expect(sentRequests[1]?.body).toBe('retry-body');
  });

  test('retry-phase interceptor filters and body rewrites use the original structured body', async () => {
    let callCount = 0;
    const sentRequests: AdapterRequest[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;
        sentRequests.push(request);

        if (callCount === 1) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    // This test is about retry-phase interceptors, not replay safety — POST is
    // used because body rewrites are the point, so it opts in to retrying a
    // non-idempotent method.
    const client = new HTTPClient({
      adapter,
      followRedirects: true,
      retryNonIdempotentMethods: true,
    });
    client.addRequestInterceptor(
      (req) => ({
        ...req,
        headers: { ...req.headers, 'x-retry-body': 'seen' },
        body: { a: 2 },
      }),
      { phases: ['retry'], bodyContainsKeys: ['a'] },
    );

    await client
      .post('https://example.com/flaky')
      .json({ a: 1 })
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 10 })
      .send();

    expect(sentRequests).toHaveLength(2);
    expect(sentRequests[1]?.headers['x-retry-body']).toBe('seen');
    expect(sentRequests[1]?.body).toBe(JSON.stringify({ a: 2 }));
    expect(sentRequests[1]?.headers['content-type']).toMatch(
      /^application\/json/,
    );
  });

  test('retry-phase interceptor throw stops further attempts and notifies default (final) error observers only', async () => {
    let adapterCalls = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: () => {
        adapterCalls++;
        return Promise.resolve({ status: 503, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const finalCodes: string[] = [];
    const retryOnlyCodes: string[] = [];

    client.addRequestInterceptor(
      () => {
        throw new Error('retry interceptor failed');
      },
      { phases: ['retry'] },
    );

    // Default = `final` only — interceptor throws always settle there, not as `retry`.
    client.addErrorObserver((err) => {
      finalCodes.push(err.code);
    });
    // Explicit `retry` — must stay empty; proves we do not emit error observers on the
    // interceptor’s RequestPhase name when it throws.
    client.addErrorObserver(
      (err) => {
        retryOnlyCodes.push(err.code);
      },
      {
        phases: ['retry'],
      },
    );

    const attemptLifecycle: string[] = [];

    const res = await client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .onAttemptStart((e) => attemptLifecycle.push(`start:${e.attemptNumber}`))
      .onAttemptEnd((e) => attemptLifecycle.push(`end:${e.attemptNumber}`))
      .send();

    expect(adapterCalls).toBe(1);
    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(false);
    expect(finalCodes).toEqual(['interceptor_error']);
    expect(retryOnlyCodes).toEqual([]);
    expect(attemptLifecycle).toEqual(['start:1', 'end:1', 'start:2', 'end:2']);
  });

  test('retry-phase interceptor rewriting requestURL to unresolvable value gets interceptor_error', async () => {
    let adapterCalls = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        adapterCalls++;

        if (adapterCalls === 1) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({
      adapter,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 0 },
    });

    const errorCodes: string[] = [];

    client.addRequestInterceptor(
      (request, phase) =>
        phase.type === 'retry'
          ? {
              ...request,
              requestURL: '//bad-retry-rewrite.example.com/path',
            }
          : request,
      { phases: ['retry'] },
    );

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/users');
    const res = await builder.send();

    expect(adapterCalls).toBe(1);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(false);
    expect(builder.state).toBe('failed');
    expect(builder.attemptCount).toBe(2);
    expect(builder.error?.code).toBe('interceptor_error');
    expect(builder.error?.cause?.message).toMatch(/could not be resolved/i);
    expect(errorCodes).toEqual(['interceptor_error']);
  });

  test('redirect-phase interceptor injects header on redirects', async () => {
    const client = makeClient({ followRedirects: true });

    client.addRequestInterceptor(
      (req) => ({
        ...req,
        headers: { ...req.headers, 'x-redirect-auth': 'bearer-xyz' },
      }),
      { phases: ['redirect'] },
    );

    const res = await client
      .get('/api/redirect/301')
      .send<{ headers: Record<string, string> }>();

    expect(res.status).toBe(200);
    expect(res.wasRedirectFollowed).toBe(true);
    // The redirect-phase interceptor should have injected the header on the redirect hop
    expect(res.body.headers['x-redirect-auth']).toBe('bearer-xyz');
  });

  test('redirect-phase interceptor rewrite uses the sent URL in redirect metadata', async () => {
    const start = 'https://example.com/start';
    const originalTarget = 'https://example.com/original';
    const rewrittenTarget = 'https://example.com/rewritten';
    let rewrittenCalls = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === start) {
          return Promise.resolve({
            status: 302,
            headers: { location: originalTarget },
            body: null,
          });
        }

        if (request.requestURL === rewrittenTarget) {
          rewrittenCalls++;

          if (rewrittenCalls === 1) {
            return Promise.resolve({ status: 503, headers: {}, body: null });
          }

          return Promise.resolve({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode('{"ok":true}'),
          });
        }

        throw new Error(`unexpected URL: ${request.requestURL}`);
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const retryRedirectTargets: string[] = [];

    client.addRequestInterceptor(
      (req, phase) =>
        phase.type === 'redirect'
          ? {
              ...req,
              requestURL: rewrittenTarget,
            }
          : req,
      { phases: ['redirect'] },
    );

    client.addResponseObserver(
      (_res, _req, phase) => {
        if (phase.type === 'retry' && phase.redirect) {
          retryRedirectTargets.push(phase.redirect.to);
        }
      },
      { phases: ['retry'] },
    );

    const res = await client
      .get(start)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 10 })
      .send();

    expect(res.status).toBe(200);
    expect(res.requestURL).toBe(rewrittenTarget);
    expect(res.redirectHistory).toEqual([rewrittenTarget]);
    expect(retryRedirectTargets).toEqual([rewrittenTarget]);
  });

  test('redirect-phase interceptor throw sets requestURL and redirectHistory to redirect target', async () => {
    const start = 'https://example.com/start';
    const target = 'https://example.com/target';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === start) {
          return Promise.resolve({
            status: 301,
            headers: { location: '/target' },
            body: null,
          });
        }
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const finalCodes: string[] = [];
    const finalObserverRequestURLs: string[] = [];

    // Same pattern as retry-phase interceptor throw: settlement is `final` only.
    client.addErrorObserver((err, request) => {
      finalCodes.push(err.code);
      finalObserverRequestURLs.push(request.requestURL);
    });

    client.addRequestInterceptor(
      () => {
        throw new Error('redirect interceptor failed');
      },
      { phases: ['redirect'] },
    );

    const builder = client.get(start);
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('interceptor_error');
    expect(finalCodes).toEqual(['interceptor_error']);
    expect(finalObserverRequestURLs).toEqual([target]);
    expect(res.initialURL).toBe(start);
    expect(res.requestURL).toBe(target);
    expect(res.redirectHistory).toEqual([target]);
    expect(builder.error?.requestURL).toBe(target);
    expect(builder.error?.redirectHistory).toEqual([target]);
  });

  test('a redirect-phase interceptor result that rewrote the hop and cannot be read reports the rewritten URL as requestURL and the last redirectHistory entry', async () => {
    const start = 'https://example.com/start';
    const target = 'https://example.com/target';
    const rewritten = 'https://example.com/rewritten';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === start) {
          return Promise.resolve({
            status: 302,
            headers: { location: target },
            body: null,
          });
        }
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(
      (request) => ({
        ...request,
        requestURL: rewritten,
        get headers(): Record<string, string> {
          throw new Error('headers could not be read');
        },
      }),
      { phases: ['redirect'] },
    );

    const builder = client.get(start);
    const res = await builder.send();

    expect(builder.error?.code).toBe('interceptor_error');
    expect(res.requestURL).toBe(rewritten);
    expect(res.redirectHistory).toEqual([rewritten]);
    expect(res.detectedRedirectURL).toBe(target);
    expect(res.wasRedirectFollowed).toBe(false);
    expect(builder.error?.requestURL).toBe(rewritten);
    expect(builder.error?.redirectHistory).toEqual([rewritten]);
  });

  test("a redirect-phase interceptor result that rewrote the hop to another origin and cannot be read is reported without the URL's userinfo", async () => {
    const start = 'https://example.com/start';
    const target = 'https://example.com/target';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === start) {
          return Promise.resolve({
            status: 302,
            headers: { location: target },
            body: null,
          });
        }
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const observerRequestURLs: string[] = [];
    client.addErrorObserver((_err, request) => {
      observerRequestURLs.push(request.requestURL);
    });
    client.addRequestInterceptor(
      (request) => ({
        ...request,
        requestURL: 'https://user:secret@other.example/x',
        get headers(): Record<string, string> {
          throw new Error('headers could not be read');
        },
      }),
      { phases: ['redirect'] },
    );

    const builder = client.get(start);
    const res = await builder.send();

    expect(builder.error?.code).toBe('interceptor_error');
    expect(res.requestURL).toBe('https://other.example/x');
    expect(res.redirectHistory).toEqual(['https://other.example/x']);
    expect(builder.error?.requestURL).toBe('https://other.example/x');
    expect(observerRequestURLs).toEqual(['https://other.example/x']);
  });

  test("a redirect-phase interceptor result that cannot be read has its requestURL read once more for the failure's report, which every report names", async () => {
    const start = 'https://example.com/start';
    const target = 'https://example.com/target';
    const answers = [
      'https://example.com/first',
      'https://example.com/second',
      'https://example.com/third',
    ];
    let reads = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === start) {
          return Promise.resolve({
            status: 302,
            headers: { location: target },
            body: null,
          });
        }
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const observerRequestURLs: string[] = [];
    client.addErrorObserver((_err, request) => {
      observerRequestURLs.push(request.requestURL);
    });
    client.addRequestInterceptor(
      (request) => ({
        ...request,
        get requestURL(): string {
          return answers[Math.min(reads++, answers.length - 1)];
        },
        get headers(): Record<string, string> {
          throw new Error('headers could not be read');
        },
      }),
      { phases: ['redirect'] },
    );

    const builder = client.get(start);
    const res = await builder.send();

    expect(builder.error?.code).toBe('interceptor_error');
    // Once as the chain copied the result, once for the report.
    expect(reads).toBe(2);
    const reported = answers[1];
    expect(res.requestURL).toBe(reported);
    expect(res.redirectHistory).toEqual([reported]);
    expect(observerRequestURLs).toEqual([reported]);
  });

  test("a bodiless GET's redirect keeps the headers describing a body, which a POST rewritten to GET drops", async () => {
    const sent: Array<{ method: string; headers: Record<string, unknown> }> =
      [];
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sent.push({ method: request.method, headers: request.headers });
        return Promise.resolve<AdapterResponse>(
          request.requestURL.endsWith('/x')
            ? { status: 302, headers: { location: '/moved' }, body: null }
            : { status: 200, headers: {}, body: null },
        );
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
      defaultHeaders: {
        'content-type': 'application/vnd.api+json',
        'content-language': 'en',
      },
    });
    const describing = (headers: Record<string, unknown>) => ({
      type: headers['content-type'],
      language: headers['content-language'],
    });

    await client.get('/x').send();
    await client.post('/x').text('hello').send();

    expect(sent.map(({ method }) => method)).toEqual([
      'GET',
      'GET',
      'POST',
      'GET',
    ]);
    expect(describing(sent[1].headers)).toEqual({
      type: 'application/vnd.api+json',
      language: 'en',
    });
    expect(describing(sent[3].headers)).toEqual({
      type: undefined,
      language: undefined,
    });
  });

  test("a redirect-phase interceptor's rewrite to GET drops the headers that describe a body, as the server's does", async () => {
    const sent: Array<{ method: string; headers: Record<string, unknown> }> =
      [];
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sent.push({ method: request.method, headers: request.headers });
        return Promise.resolve<AdapterResponse>(
          request.requestURL.endsWith('/x')
            ? { status: 307, headers: { location: '/moved' }, body: null }
            : { status: 200, headers: {}, body: null },
        );
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });
    client.addRequestInterceptor((request) => ({ ...request, method: 'GET' }), {
      phases: ['redirect'],
    });

    await client
      .post('/x')
      .headers({ 'content-type': 'application/json', 'content-language': 'en' })
      .send();

    expect(sent.map(({ method }) => method)).toEqual(['POST', 'GET']);
    expect({
      type: sent[1].headers['content-type'],
      language: sent[1].headers['content-language'],
    }).toEqual({ type: undefined, language: undefined });
  });

  test("a redirect-phase interceptor's rewrite to GET that keeps the body keeps the headers that describe it", async () => {
    const sent: Array<{
      method: string;
      body: unknown;
      headers: Record<string, unknown>;
    }> = [];
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sent.push({
          method: request.method,
          body: request.body,
          headers: request.headers,
        });
        return Promise.resolve<AdapterResponse>(
          request.requestURL.endsWith('/x')
            ? { status: 307, headers: { location: '/moved' }, body: null }
            : { status: 200, headers: {}, body: null },
        );
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });
    client.addRequestInterceptor((request) => ({ ...request, method: 'GET' }), {
      phases: ['redirect'],
    });

    await client
      .post('/x')
      .headers({
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      })
      .body(new Uint8Array([1, 2, 3]))
      .send();

    expect(sent.map(({ method }) => method)).toEqual(['POST', 'GET']);
    expect(sent[1].body).toBeDefined();
    expect({
      type: sent[1].headers['content-type'],
      encoding: sent[1].headers['content-encoding'],
    }).toEqual({ type: 'application/json', encoding: 'gzip' });
  });

  test('a GET whose body sends nothing keeps the headers that describe a body on a 303, as one with none does', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sent.push(request.headers);
        return Promise.resolve<AdapterResponse>(
          request.requestURL.endsWith('/x')
            ? { status: 303, headers: { location: '/moved' }, body: null }
            : { status: 200, headers: {}, body: null },
        );
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });

    await client
      .get('/x')
      .headers({ 'content-type': 'application/octet-stream' })
      .body(new Uint8Array(0))
      .send();

    expect(sent).toHaveLength(2);
    expect(sent[1]['content-type']).toBe('application/octet-stream');
  });

  test('a body a redirect-phase interceptor empties goes without the headers that describe it', async () => {
    const sent: Array<{ body: unknown; headers: Record<string, unknown> }> = [];
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sent.push({ body: request.body, headers: request.headers });
        return Promise.resolve<AdapterResponse>(
          request.requestURL.endsWith('/x')
            ? { status: 307, headers: { location: '/moved' }, body: null }
            : { status: 200, headers: {}, body: null },
        );
      },
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.com',
      followRedirects: true,
    });
    client.addRequestInterceptor((request) => ({ ...request, body: '' }), {
      phases: ['redirect'],
    });

    await client
      .post('/x')
      .headers({
        'content-type': 'application/octet-stream',
        'content-encoding': 'gzip',
        'content-language': 'en',
      })
      .body(new TextEncoder().encode('hello'))
      .send();

    expect(sent).toHaveLength(2);
    expect(sent[0].headers['content-encoding']).toBe('gzip');
    expect({
      encoding: sent[1].headers['content-encoding'],
      language: sent[1].headers['content-language'],
    }).toEqual({ encoding: undefined, language: undefined });
  });

  test("a redirect-phase interceptor's https upgrade of a hop that then fails is reported without userinfo, as a followed hop goes out", async () => {
    const start = 'http://u:p@example.com/start';
    const upgraded = 'https://u:p@example.com/target';
    const reported = 'https://example.com/target';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve<AdapterResponse>(
          request.requestURL === start
            ? { status: 302, headers: { location: '/target' }, body: null }
            : { status: 200, headers: {}, body: null },
        ),
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(
      (request) => ({
        ...request,
        requestURL: upgraded,
        get headers(): Record<string, string> {
          throw new Error('headers could not be read');
        },
      }),
      { phases: ['redirect'] },
    );

    const builder = client.get(start);
    const res = await builder.send();

    expect(builder.error?.code).toBe('interceptor_error');
    expect(res.redirectHistory).toEqual([reported]);
    expect(res.requestURL).toBe(reported);
  });

  test('redirect-phase interceptor cancel sets requestURL and redirectHistory to redirect target', async () => {
    const start = 'https://example.com/a';
    const target = 'https://example.com/b';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === start) {
          return Promise.resolve({
            status: 302,
            headers: { location: target },
            body: null,
          });
        }
        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const finalObserverRequestURLs: string[] = [];
    client.addErrorObserver((_err, request) => {
      finalObserverRequestURLs.push(request.requestURL);
    });
    client.addRequestInterceptor(
      () => ({ cancel: true as const, reason: 'no redirect' }),
      { phases: ['redirect'] },
    );

    const res = await client.get(start).send();

    expect(res.isCanceled).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(finalObserverRequestURLs).toEqual([target]);
    expect(res.initialURL).toBe(start);
    expect(res.requestURL).toBe(target);
    expect(res.redirectHistory).toEqual([target]);
  });

  test('redirect-phase interceptor throw on second hop preserves original initialURL and full history', async () => {
    const a = 'https://example.com/a';
    const b = 'https://example.com/b';
    const c = 'https://example.com/c';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === a) {
          return Promise.resolve({
            status: 301,
            headers: { location: b },
            body: null,
          });
        }
        if (request.requestURL === b) {
          return Promise.resolve({
            status: 301,
            headers: { location: c },
            body: null,
          });
        }
        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        });
      },
    };

    let redirectHop = 0;
    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(
      (_req, phase) => {
        if (phase.type !== 'redirect') {
          return _req;
        }
        redirectHop++;
        if (redirectHop === 2) {
          throw new Error('fail on second redirect');
        }
        return _req;
      },
      { phases: ['redirect'] },
    );

    const res = await client.get(a).send();

    expect(res.initialURL).toBe(a);
    expect(res.requestURL).toBe(c);
    expect(res.redirectHistory).toEqual([b, c]);
  });

  test('redirect-phase interceptor rewriting requestURL to unresolvable value gets interceptor_error', async () => {
    let adapterCalls = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        adapterCalls++;

        if (request.requestURL === 'https://example.com/start') {
          return Promise.resolve({
            status: 302,
            headers: { location: 'https://example.com/redirected' },
            body: null,
          });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const errorCodes: string[] = [];

    client.addRequestInterceptor(
      (request, phase) =>
        phase.type === 'redirect'
          ? {
              ...request,
              requestURL: '//bad-redirect-rewrite.example.com/path',
            }
          : request,
      { phases: ['redirect'] },
    );
    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/start');
    const res = await builder.send();

    expect(adapterCalls).toBe(1);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(false);
    expect(builder.state).toBe('failed');
    expect(builder.attemptCount).toBe(1);
    expect(builder.error?.code).toBe('interceptor_error');
    expect(builder.error?.cause?.message).toMatch(/could not be resolved/i);
    expect(errorCodes).toEqual(['interceptor_error']);
  });

  test('redirect-phase response observer sees post-interceptor request on subsequent hops', async () => {
    const a = 'https://example.com/a';
    const b = 'https://example.com/b';
    const c = 'https://example.com/c';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === a) {
          return Promise.resolve({
            status: 301,
            headers: { location: b },
            body: null,
          });
        }

        if (request.requestURL === b) {
          return Promise.resolve({
            status: 301,
            headers: { location: c },
            body: null,
          });
        }
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    // Redirect interceptor stamps a header on every redirect hop it processes
    client.addRequestInterceptor(
      (req) => ({
        ...req,
        headers: { ...req.headers, 'x-intercepted': 'yes' },
      }),
      { phases: ['redirect'] },
    );

    // Collect the `request` argument passed to the redirect-phase response observer
    const observedHeaders: Array<Record<string, string | string[]>> = [];
    client.addResponseObserver(
      (_res, request) => {
        observedHeaders.push({ ...request.headers });
      },
      { phases: ['redirect'] },
    );

    await client.get(a).send();

    // Hop 1 (a→b): observer fires with currentInterceptedRequest = finalRequest
    // (post-initial-interceptor). The redirect interceptor for hop a→b hasn't run
    // yet — no x-intercepted header.
    expect(observedHeaders[0]['x-intercepted']).toBeUndefined();
    // Hop 2 (b→c): observer fires with currentInterceptedRequest = redirectIntercept
    // from hop a→b (post-interceptor). Before the fix it used redirectRequest
    // (pre-interceptor) and x-intercepted would be absent.
    expect(observedHeaders[1]['x-intercepted']).toBe('yes');
  });

  test('interceptor context contains initialURL and redirectHistory during redirect', async () => {
    const a = 'https://example.com/a';
    const b = 'https://example.com/b';
    const c = 'https://example.com/c';

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === a) {
          return Promise.resolve({
            status: 301,
            headers: { location: b },
            body: null,
          });
        }
        if (request.requestURL === b) {
          return Promise.resolve({
            status: 302,
            headers: { location: c },
            body: null,
          });
        }
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const contexts: RequestInterceptorContext[] = [];

    client.addRequestInterceptor(
      (req, _phase, context) => {
        contexts.push({
          ...context,
          redirectHistory: [...context.redirectHistory],
        });
        return req;
      },
      { phases: ['initial', 'redirect'] },
    );

    const res = await client.get(a).send();

    expect(contexts).toHaveLength(3);
    // All phases share the same requestID
    expect(contexts[0].requestID).toBe(res.requestID);
    expect(contexts[1].requestID).toBe(res.requestID);
    expect(contexts[2].requestID).toBe(res.requestID);
    // Initial phase: attempt 1, no redirects yet
    expect(contexts[0].initialURL).toBe(a);
    expect(contexts[0].redirectHistory).toEqual([]);
    expect(contexts[0].attemptNumber).toBe(1);
    // First redirect hop: attempt 2 (continues from attempt 1)
    expect(contexts[1].initialURL).toBe(a);
    expect(contexts[1].redirectHistory).toEqual([b]);
    expect(contexts[1].attemptNumber).toBe(2);
    // Second redirect hop: attempt 3
    expect(contexts[2].initialURL).toBe(a);
    expect(contexts[2].redirectHistory).toEqual([b, c]);
    expect(contexts[2].attemptNumber).toBe(3);
  });

  test('one request can traverse initial, redirect, retry, and final phases in order', async () => {
    const start = 'https://example.com/start';
    const target = 'https://example.com/target';
    let targetCalls = 0;
    const phaseLog: string[] = [];
    const sentSnapshots: Array<{
      url: string;
      headers: Record<string, string | string[]>;
    }> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sentSnapshots.push({
          url: request.requestURL,
          headers: { ...request.headers },
        });

        if (request.requestURL === start) {
          return Promise.resolve({
            status: 302,
            headers: { location: target },
            body: null,
          });
        }

        if (request.requestURL === target) {
          targetCalls++;

          if (targetCalls === 1) {
            return Promise.resolve({ status: 503, headers: {}, body: null });
          }

          return Promise.resolve({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode('{"ok":true}'),
          });
        }

        throw new Error(`unexpected URL: ${request.requestURL}`);
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    client.addRequestInterceptor((req, phase) => {
      phaseLog.push(`request:${phase.type}:${req.requestURL}`);
      return {
        ...req,
        headers: { ...req.headers, 'x-initial-phase': 'yes' },
      };
    });

    client.addRequestInterceptor(
      (req, phase) => {
        if (phase.type !== 'redirect') {
          throw new Error(`unexpected phase: ${phase.type}`);
        }

        phaseLog.push(`request:${phase.type}:${req.requestURL}`);
        return {
          ...req,
          headers: { ...req.headers, 'x-redirect-phase': String(phase.hop) },
        };
      },
      { phases: ['redirect'] },
    );

    client.addRequestInterceptor(
      (req, phase) => {
        if (phase.type !== 'retry') {
          throw new Error(`unexpected phase: ${phase.type}`);
        }

        phaseLog.push(
          `request:${phase.type}:${req.requestURL}:attempt:${phase.attempt}/${phase.maxAttempts}`,
        );
        return {
          ...req,
          headers: { ...req.headers, 'x-retry-phase': String(phase.attempt) },
        };
      },
      { phases: ['retry'] },
    );

    client.addResponseObserver(
      (res, _req, phase) => {
        if (phase.type !== 'redirect') {
          throw new Error(`unexpected phase: ${phase.type}`);
        }

        phaseLog.push(`response:${phase.type}:${res.status}:hop:${phase.hop}`);
      },
      { phases: ['redirect'] },
    );

    client.addResponseObserver(
      (res, _req, phase) => {
        if (phase.type !== 'retry') {
          throw new Error(`unexpected phase: ${phase.type}`);
        }

        phaseLog.push(
          `response:${phase.type}:${res.status}:attempt:${phase.attempt}/${phase.maxAttempts}`,
        );
      },
      { phases: ['retry'] },
    );

    client.addResponseObserver((res, request, phase) => {
      phaseLog.push(
        `response:${phase.type}:${res.status}:${request.requestURL}`,
      );
    });

    const res = await client
      .get(start)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 10 })
      .send<{ ok: boolean }>();

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.requestURL).toBe(target);
    expect(res.redirectHistory).toEqual([target]);

    expect(phaseLog).toEqual([
      `request:initial:${start}`,
      'response:redirect:302:hop:1',
      `request:redirect:${target}`,
      'response:retry:503:attempt:2/3',
      `request:retry:${target}:attempt:3/3`,
      `response:final:200:${target}`,
    ]);

    expect(sentSnapshots).toEqual([
      {
        url: start,
        headers: expect.objectContaining({
          'x-initial-phase': 'yes',
        }),
      },
      {
        url: target,
        headers: expect.objectContaining({
          'x-initial-phase': 'yes',
          'x-redirect-phase': '1',
        }),
      },
      {
        url: target,
        headers: expect.objectContaining({
          'x-initial-phase': 'yes',
          'x-redirect-phase': '1',
          'x-retry-phase': '3',
        }),
      },
    ]);
  });

  test('retry phase numbering accounts for retries spent before a redirect', async () => {
    const start = 'https://example.com/start';
    const target = 'https://example.com/target';
    let startCalls = 0;
    let targetCalls = 0;
    const phases: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        if (request.requestURL === start) {
          startCalls++;

          if (startCalls === 1) {
            return Promise.resolve({ status: 503, headers: {}, body: null });
          }

          return Promise.resolve({
            status: 302,
            headers: { location: target },
            body: null,
          });
        }

        targetCalls++;

        if (targetCalls === 1) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    client.addRequestInterceptor(
      (request, phase) => {
        if (phase.type === 'retry') {
          phases.push(`request:${phase.attempt}/${phase.maxAttempts}`);
        }

        return request;
      },
      { phases: ['retry'] },
    );
    client.addResponseObserver(
      (_response, _request, phase) => {
        if (phase.type === 'retry') {
          phases.push(`response:${phase.attempt}/${phase.maxAttempts}`);
        }
      },
      { phases: ['retry'] },
    );

    const response = await client
      .get(start)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 })
      .send();

    expect(response.status).toBe(200);
    expect(phases).toEqual([
      'response:1/3',
      'request:2/3',
      'response:3/4',
      'request:4/4',
    ]);
  });

  test('one request can traverse initial, redirect, retry, and final error phases in order', async () => {
    const start = 'https://example.com/start';
    const target = 'https://example.com/target';
    let targetCalls = 0;
    const phaseLog: string[] = [];
    const sentSnapshots: Array<{
      url: string;
      headers: Record<string, string | string[]>;
    }> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        sentSnapshots.push({
          url: request.requestURL,
          headers: { ...request.headers },
        });

        if (request.requestURL === start) {
          return Promise.resolve({
            status: 302,
            headers: { location: target },
            body: null,
          });
        }

        if (request.requestURL === target) {
          targetCalls++;

          if (targetCalls <= 2) {
            throw new Error(`transient target failure ${targetCalls}`);
          }
        }

        throw new Error(`unexpected URL: ${request.requestURL}`);
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    client.addRequestInterceptor((req, phase) => {
      phaseLog.push(`request:${phase.type}:${req.requestURL}`);
      return {
        ...req,
        headers: { ...req.headers, 'x-initial-phase': 'yes' },
      };
    });

    client.addRequestInterceptor(
      (req, phase) => {
        if (phase.type !== 'redirect') {
          throw new Error(`unexpected phase: ${phase.type}`);
        }

        phaseLog.push(`request:${phase.type}:${req.requestURL}`);
        return {
          ...req,
          headers: { ...req.headers, 'x-redirect-phase': String(phase.hop) },
        };
      },
      { phases: ['redirect'] },
    );

    client.addRequestInterceptor(
      (req, phase) => {
        if (phase.type !== 'retry') {
          throw new Error(`unexpected phase: ${phase.type}`);
        }

        phaseLog.push(
          `request:${phase.type}:${req.requestURL}:attempt:${phase.attempt}`,
        );
        return {
          ...req,
          headers: { ...req.headers, 'x-retry-phase': String(phase.attempt) },
        };
      },
      { phases: ['retry'] },
    );

    client.addResponseObserver(
      (res, _req, phase) => {
        if (phase.type !== 'redirect') {
          throw new Error(`unexpected phase: ${phase.type}`);
        }

        phaseLog.push(`response:${phase.type}:${res.status}:hop:${phase.hop}`);
      },
      { phases: ['redirect'] },
    );

    client.addErrorObserver(
      (err, request, phase) => {
        if (phase.type !== 'retry') {
          throw new Error(`unexpected phase: ${phase.type}`);
        }

        phaseLog.push(
          `error:${phase.type}:${err.code}:${request.requestURL}:attempt:${phase.attempt}`,
        );
      },
      { phases: ['retry'] },
    );

    client.addErrorObserver((err, request, phase) => {
      phaseLog.push(`error:${phase.type}:${err.code}:${request.requestURL}`);
    });

    const builder = client
      .get(start)
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 10 });
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(res.requestURL).toBe(target);
    expect(res.redirectHistory).toEqual([target]);
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.isRetriesExhausted).toBe(true);

    expect(phaseLog).toEqual([
      `request:initial:${start}`,
      'response:redirect:302:hop:1',
      `request:redirect:${target}`,
      `error:retry:adapter_error:${target}:attempt:2`,
      `request:retry:${target}:attempt:3`,
      `error:final:adapter_error:${target}`,
    ]);

    expect(sentSnapshots).toEqual([
      {
        url: start,
        headers: expect.objectContaining({
          'x-initial-phase': 'yes',
        }),
      },
      {
        url: target,
        headers: expect.objectContaining({
          'x-initial-phase': 'yes',
          'x-redirect-phase': '1',
        }),
      },
      {
        url: target,
        headers: expect.objectContaining({
          'x-initial-phase': 'yes',
          'x-redirect-phase': '1',
          'x-retry-phase': '3',
        }),
      },
    ]);
  });

  test('cancel from initial-phase interceptor returns canceled response', async () => {
    const adapterCalls: string[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        adapterCalls.push(request.requestURL);
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const errorCodes: string[] = [];

    client.addRequestInterceptor(() => ({
      cancel: true as const,
      reason: 'blocked by policy',
    }));

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/blocked');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isCanceled).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('canceled');

    // Adapter should never have been called
    expect(adapterCalls).toEqual([]);
    expect(errorCodes.length).toBeGreaterThan(0);
  });

  test('cancel from retry-phase interceptor stops retries', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;
        return Promise.resolve({ status: 503, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    // Cancel on the second attempt (retry phase)
    client.addRequestInterceptor(
      () => ({ cancel: true as const, reason: 'no more retries' }),
      { phases: ['retry'] },
    );

    const attemptLifecycle: string[] = [];

    const res = await client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .onAttemptStart((e) => attemptLifecycle.push(`start:${e.attemptNumber}`))
      .onAttemptEnd((e) => attemptLifecycle.push(`end:${e.attemptNumber}`))
      .send();

    expect(res.isCanceled).toBe(true);
    expect(res.isFailed).toBe(true);
    // Only one adapter call — the initial attempt. Retry was canceled by interceptor.
    expect(callCount).toBe(1);
    expect(attemptLifecycle).toEqual(['start:1', 'end:1', 'start:2', 'end:2']);
  });

  test('interceptor registered for initial phase only does not run on retry', async () => {
    let callCount = 0;
    let interceptorCalls = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount < 2) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    // Default phase = initial only
    client.addRequestInterceptor((req) => {
      interceptorCalls++;
      return req;
    });

    await client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 })
      .send();

    // Interceptor only ran once (initial), not on the retry
    expect(interceptorCalls).toBe(1);
    expect(callCount).toBe(2);
  });

  test('default response observer fires once after retries finish (final phase only)', async () => {
    let callCount = 0;
    const observedStatuses: number[] = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount < 2) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    // Only observe final phase (default)
    client.addResponseObserver((res) => {
      observedStatuses.push(res.status);
    });

    const res = await client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 })
      .send();

    expect(res.status).toBe(200);
    // Observer should only fire once — on the final successful response
    expect(observedStatuses).toEqual([200]);
  });

  test('response observer with phases retry fires once per retryable HTTP response before final', async () => {
    let callCount = 0;
    const finalStatuses: number[] = [];
    const retrySnapshots: Array<{
      status: number;
      phase:
        | { type: 'retry'; attempt: number; redirect?: RedirectHopInfo }
        | { type: string; attempt: number };
    }> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount < 3) {
          return Promise.resolve({ status: 503, headers: {}, body: null });
        }

        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true}'),
        });
      },
    };

    const client = new HTTPClient({ adapter });

    // Default = `final` only — one call with the successful 200 after retries complete.
    client.addResponseObserver((res) => {
      finalStatuses.push(res.status);
    });
    // Opt in to `retry` — one call per retryable 503 before the next attempt.
    client.addResponseObserver(
      (res, _req, phase) => {
        retrySnapshots.push({
          status: res.status,
          phase:
            phase.type === 'retry'
              ? {
                  type: phase.type,
                  attempt: phase.attempt,
                  ...(phase.redirect !== undefined
                    ? { redirect: phase.redirect }
                    : {}),
                }
              : { type: phase.type, attempt: -1 },
        });
      },
      { phases: ['retry'] },
    );

    const res = await client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 3, delayMS: 10 })
      .send();

    expect(res.status).toBe(200);
    expect(finalStatuses).toEqual([200]);
    expect(retrySnapshots).toEqual([
      {
        status: 503,
        phase: { type: 'retry', attempt: 1 },
      },
      {
        status: 503,
        phase: { type: 'retry', attempt: 2 },
      },
    ]);
  });

  test('error observer with phases retry fires when adapter throws and a retry follows', async () => {
    let callCount = 0;
    const finalOnlyCodes: string[] = [];
    const retryOutcomes: Array<{ code: string; attempt: number }> = [];

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;
        if (callCount < 2) {
          throw new Error('transient');
        }
        return Promise.resolve({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
        });
      },
    };

    const client = new HTTPClient({ adapter });

    // Default error observers only run on phase `final`. The first throw is retried, so
    // `send()` must not notify them yet — we assert `finalOnlyCodes` stays empty.
    client.addErrorObserver((err) => {
      finalOnlyCodes.push(err.code);
    });

    // Opt in to `retry` to observe the intermediate adapter_error (same code shape as
    // terminal failures, but phase is `retry` while another attempt will run).
    client.addErrorObserver(
      (err, _req, phase) => {
        if (phase.type === 'retry') {
          retryOutcomes.push({ code: err.code, attempt: phase.attempt });
        }
      },
      { phases: ['retry'] },
    );

    const res = await client
      .get('https://example.com/flaky')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 10 })
      .send();

    expect(res.status).toBe(200);
    expect(finalOnlyCodes).toEqual([]);
    expect(retryOutcomes).toEqual([{ code: 'adapter_error', attempt: 1 }]);
  });

  test('adapter that throws gets adapter_error code', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        throw new Error('DNS lookup failed');
      },
    };

    const client = new HTTPClient({ adapter });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/test');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.message).toBe('Adapter error');
    expect(builder.error?.cause?.message).toBe('DNS lookup failed');
    expect(errorCodes).toEqual(['adapter_error']);
  });

  test('adapter that throws during redirect gets adapter_error code', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        // First call returns redirect
        if (callCount === 1) {
          return Promise.resolve({
            status: 301,
            headers: { location: 'https://example.com/redirected' },
            body: null,
          });
        }

        // Second call (redirect hop) throws
        throw new Error('Connection refused');
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/test');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(true);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.message).toBe('Adapter error');
    expect(builder.error?.cause?.message).toBe('Connection refused');
    expect(errorCodes).toEqual(['adapter_error']);
  });

  test('redirect hop sets isRetriesExhausted when shared retry budget is exhausted', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount === 1) {
          return Promise.resolve({
            status: 301,
            headers: { location: 'https://example.com/redirected' },
            body: null,
          });
        }

        throw new Error('fail');
      },
    };

    const client = new HTTPClient({
      adapter,
      followRedirects: true,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
    });

    const builder = client.get('https://example.com/start');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(builder.error?.code).toBe('adapter_error');
    expect(builder.error?.isRetriesExhausted).toBe(true);
  });

  test('redirect hop sets isRetriesExhausted when status 0 exhausts retry policy', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount === 1) {
          return Promise.resolve({
            status: 301,
            headers: { location: 'https://example.com/redirected' },
            body: null,
          });
        }

        return Promise.resolve({
          status: 0,
          headers: {},
          body: null,
        });
      },
    };

    const client = new HTTPClient({
      adapter,
      followRedirects: true,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
    });

    const builder = client.get('https://example.com/start');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(builder.error?.code).toBe('network_error');
    expect(builder.error?.isRetriesExhausted).toBe(true);
  });

  test('does not add inferred text/plain when interceptor sets Content-Type with mixed-case key', async () => {
    let capturedHeaders: Record<string, string | string[]> = {};

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (request: AdapterRequest): Promise<AdapterResponse> => {
        capturedHeaders = request.headers;
        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });

    client.addRequestInterceptor(
      (req) => ({
        ...req,
        headers: { ...req.headers, 'Content-Type': 'application/json' },
      }),
      { phases: ['initial'] },
    );

    await client.post('https://example.com/api').body('"hi"').send();

    expect(capturedHeaders['content-type']).toBe('application/json');
  });

  test('adapter that returns status: 0 cleanly gets network_error code', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        // Well-behaved adapter that handles network error gracefully
        return Promise.resolve({
          status: 0,
          headers: {},
          body: null,
        });
      },
    };

    const client = new HTTPClient({ adapter });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/test');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('network_error');
    expect(builder.error?.message).toBe('Network error');
    expect(builder.error?.cause).toBeUndefined();
    expect(errorCodes).toEqual(['network_error']);
  });

  test('adapter that marks transport error with status: 0 gets network_error code', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 0,
          isTransportError: true,
          headers: {},
          body: null,
          errorCause: new Error('socket hang up'),
        }),
    };

    const client = new HTTPClient({ adapter });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/test');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('network_error');
    expect(builder.error?.message).toBe('Network error');
    expect(builder.error?.cause?.message).toBe('socket hang up');
    expect(errorCodes).toEqual(['network_error']);
  });

  test('adapter that returns status: 0 during redirect gets network_error code', async () => {
    let callCount = 0;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        callCount++;

        if (callCount === 1) {
          return Promise.resolve({
            status: 301,
            headers: { location: 'https://example.com/redirected' },
            body: null,
          });
        }

        return Promise.resolve({
          status: 0,
          headers: {},
          body: null,
        });
      },
    };

    const client = new HTTPClient({ adapter, followRedirects: true });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/test');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(true);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(res.requestURL).toBe('https://example.com/redirected');
    expect(res.redirectHistory).toEqual(['https://example.com/redirected']);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('network_error');
    expect(builder.error?.message).toBe('Network error');
    expect(builder.error?.cause).toBeUndefined();
    expect(builder.error?.wasRedirectDetected).toBe(true);
    expect(builder.error?.wasRedirectFollowed).toBe(true);
    expect(builder.error?.requestURL).toBe('https://example.com/redirected');
    expect(builder.error?.redirectHistory).toEqual([
      'https://example.com/redirected',
    ]);
    expect(errorCodes).toEqual(['network_error']);
  });

  test('interceptor that throws gets interceptor_error code', async () => {
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        });
      },
    };

    const client = new HTTPClient({ adapter });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    // Add interceptor that throws
    client.addRequestInterceptor(
      () => {
        throw new Error('Interceptor bug');
      },
      { phases: ['initial'] },
    );

    const builder = client.get('https://example.com/test');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(false);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('interceptor_error');
    expect(builder.error?.message).toBe('Interceptor error');
    expect(builder.error?.cause?.message).toBe('Interceptor bug');
    expect(errorCodes).toEqual(['interceptor_error']);
  });

  test('an unsupported request body is refused as it is handed over', async () => {
    let wasAdapterCalled = false;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        wasAdapterCalled = true;
        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        });
      },
    };

    const client = new HTTPClient({
      adapter,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
    });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    // Refused by the setter, as `params()` refuses a query it cannot copy: there is no
    // copy of the body to take, so nothing is sent and no error is reported.
    const builder = client.post('https://example.com/test');
    expect(() => builder.body(new URLSearchParams({ a: '1' }))).toThrow(
      /Unsupported request body type/i,
    );
    expect(() =>
      client.post('https://example.com/test', {
        body: new URLSearchParams({ a: '1' }),
      }),
    ).toThrow(TypeError);
    expect(builder.state).toBe('pending');

    const res = await builder.send();

    expect(res.status).toBe(200);
    expect(wasAdapterCalled).toBe(true);
    expect(errorCodes).toEqual([]);
  });

  test('error observer receives the effective request timeout on setup failures', async () => {
    let wasAdapterCalled = false;
    let observedTimeout: number | undefined;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        wasAdapterCalled = true;
        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        });
      },
    };

    const client = new HTTPClient({ adapter });

    client.addErrorObserver((_err, req) => {
      observedTimeout = req.timeout;
    });

    // `streamResponse` needs NodeAdapter: refused at setup, before any attempt.
    const res = await client
      .post('https://example.com/test')
      .timeout(6_789)
      .streamResponse(() => null)
      .send();

    expect(wasAdapterCalled).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(observedTimeout).toBe(6_789);
  });

  test('unsupported request body from interceptor gets interceptor_error code', async () => {
    let wasAdapterCalled = false;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        wasAdapterCalled = true;
        return Promise.resolve({
          status: 200,
          headers: {},
          body: null,
        });
      },
    };

    const client = new HTTPClient({ adapter });
    const errorCodes: string[] = [];

    client.addRequestInterceptor((request) => ({
      ...request,
      body: new URLSearchParams({ a: '1' }),
    }));
    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.post('https://example.com/test').json({
      ok: true,
    });
    const res = await builder.send();

    expect(wasAdapterCalled).toBe(false);
    expect(res.status).toBe(0);
    expect(res.isNetworkError).toBe(false);
    expect(res.isFailed).toBe(true);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('interceptor_error');
    expect(builder.error?.cause?.message).toMatch(
      /Unsupported request body type/i,
    );
    expect(errorCodes).toEqual(['interceptor_error']);
  });

  test('non-mock protocol-relative URL without baseURL gets request_setup_error', async () => {
    let wasAdapterCalled = false;

    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        wasAdapterCalled = true;
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({ adapter });
    const errorCodes: string[] = [];

    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('//example.com/users');
    const res = await builder.send();

    expect(wasAdapterCalled).toBe(false);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(false);
    expect(builder.state).toBe('failed');
    expect(builder.attemptCount).toBe(0);
    expect(builder.error?.code).toBe('request_setup_error');
    expect(builder.error?.cause?.message).toMatch(/could not be resolved/i);
    expect(errorCodes).toEqual(['request_setup_error']);
  });

  test('MockAdapter without baseURL resolves path-only requests to http://localhost', async () => {
    const adapter = new MockAdapter();
    let interceptedURL: string | undefined;

    adapter.routes.get('/users', () => ({
      status: 200,
      body: { ok: true },
    }));

    const client = new HTTPClient({ adapter });

    client.addRequestInterceptor((request) => {
      interceptedURL = request.requestURL;
      return request;
    });

    const res = await client.get('/users').send<{ ok: boolean }>();

    expect(interceptedURL).toBe('http://localhost/users');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('a response or error observer that throws or rejects does not reject send()', async () => {
    // Observers run through `safeHandleCallbackAndWait`, so a throw is reported and the
    // request outcome stands. Progress and attempt hooks have this integration test;
    // observers did not, and a regression here turns a 200 into a rejected `send()`.
    // The console is muted only to keep the output clean: the failures go out on the
    // global `'error'` channel, and where they land depends on what else is listening.
    muteConsoleError();
    const adapter = new MockAdapter();

    adapter.routes.get('/ok', () => ({ status: 200, body: { ok: true } }));

    const client = new HTTPClient({ adapter });
    let responseObserverCalls = 0;
    let errorObserverCalls = 0;

    client.addResponseObserver(() => {
      responseObserverCalls++;

      throw new Error('response observer boom');
    });
    client.addResponseObserver(async () => {
      responseObserverCalls++;
      await Promise.resolve();

      throw new Error('response observer rejected');
    });
    try {
      const ok = await client.get('/ok').send<{ ok: boolean }>();

      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true });
      expect(responseObserverCalls).toBe(2);

      // Error observers run on a transport failure, not on a status: an adapter that
      // rejects `send()`.
      const failing: HTTPAdapter = {
        getType: () => 'node',
        send: () => Promise.reject(new Error('socket hang up')),
      };
      const failingClient = new HTTPClient({ adapter: failing });

      failingClient.addErrorObserver(() => {
        errorObserverCalls++;

        throw new Error('error observer boom');
      });
      failingClient.addErrorObserver(async () => {
        errorObserverCalls++;
        await Promise.resolve();

        throw new Error('error observer rejected');
      });

      const broken = await failingClient
        .get('https://example.com/broken')
        .send();

      expect(broken.isFailed).toBe(true);
      expect(errorObserverCalls).toBe(2);
    } finally {
      restoreConsoleError();
    }
  });

  test('MockAdapter without baseURL resolves slashless relative requests to http://localhost', async () => {
    const adapter = new MockAdapter();
    let interceptedURL: string | undefined;

    adapter.routes.get('/users', () => ({
      status: 200,
      body: { ok: true },
    }));

    const client = new HTTPClient({ adapter });

    client.addRequestInterceptor((request) => {
      interceptedURL = request.requestURL;
      return request;
    });

    const res = await client.get('users').send<{ ok: boolean }>();

    expect(interceptedURL).toBe('http://localhost/users');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('MockAdapter without baseURL resolves protocol-relative request paths to http', async () => {
    const adapter = new MockAdapter();
    let wasRouteCalled = false;
    let interceptedURL: string | undefined;

    adapter.routes.get('/users', () => {
      wasRouteCalled = true;
      return { status: 200, body: { ok: true } };
    });

    const client = new HTTPClient({ adapter });
    client.addRequestInterceptor((request) => {
      interceptedURL = request.requestURL;
      return request;
    });
    const builder = client.get('//example.com/users');
    const res = await builder.send();

    expect(wasRouteCalled).toBe(true);
    expect(interceptedURL).toBe('http://example.com/users');
    expect(res.status).toBe(200);
    expect(res.isFailed).toBe(false);
    expect(builder.error).toBeNull();
  });

  test('MockAdapter without baseURL joins a relative path with a colon in its first segment, as a baseURL does', async () => {
    const adapter = new MockAdapter();
    const seen: string[] = [];
    adapter.routes.post('/items:batchGet', (request) => {
      seen.push(request.path);
      return { status: 200, body: { ok: true } };
    });

    const client = new HTTPClient({ adapter });
    const response = await client.post('items:batchGet').send();

    expect(response.status).toBe(200);
    expect(response.requestURL).toBe('http://localhost/items:batchGet');
    expect(seen).toEqual(['/items:batchGet']);
  });

  test('MockAdapter without baseURL still rejects non-http absolute-like paths', async () => {
    const adapter = new MockAdapter();
    let wasRouteCalled = false;

    adapter.routes.get('/ftp://files.test/x', () => {
      wasRouteCalled = true;
      return { status: 200, body: { ok: true } };
    });

    const client = new HTTPClient({ adapter });
    const builder = client.get('ftp://files.test/x');
    const res = await builder.send();

    expect(wasRouteCalled).toBe(false);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('request_setup_error');
    expect(builder.error?.cause?.message).toBe(
      '[HTTPClient] Request URL is not a valid absolute http(s) URL.',
    );
  });

  test('MockAdapter interceptor rejects path-only requestURL rewrites without baseURL', async () => {
    const adapter = new MockAdapter();
    let wasRouteCalled = false;

    adapter.routes.get('/rewritten', () => {
      wasRouteCalled = true;
      return {
        status: 200,
        body: { ok: true },
      };
    });

    const client = new HTTPClient({ adapter });

    client.addRequestInterceptor((request) => ({
      ...request,
      requestURL: '/rewritten',
    }));

    const builder = client.get('/users');
    const res = await builder.send();

    expect(wasRouteCalled).toBe(false);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('interceptor_error');
    expect(builder.error?.cause?.message).toMatch(
      /interceptor rewrote requestURL/i,
    );
  });

  test('MockAdapter interceptor still rejects protocol-relative rewrites without baseURL', async () => {
    const adapter = new MockAdapter();
    let wasRouteCalled = false;

    adapter.routes.get('/users', () => {
      wasRouteCalled = true;
      return {
        status: 200,
        body: { ok: true },
      };
    });

    const client = new HTTPClient({ adapter });

    client.addRequestInterceptor((request) => ({
      ...request,
      requestURL: '//bad-rewrite.example.com/path',
    }));

    const builder = client.get('/users');
    const res = await builder.send();

    expect(wasRouteCalled).toBe(false);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.code).toBe('interceptor_error');
  });

  test('interceptor rewriting requestURL to unresolvable value gets interceptor_error', async () => {
    let wasAdapterCalled = false;

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (_request: AdapterRequest): Promise<AdapterResponse> => {
        wasAdapterCalled = true;
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
    };

    const client = new HTTPClient({ adapter });
    const errorCodes: string[] = [];

    client.addRequestInterceptor((request) => ({
      ...request,
      requestURL: '//bad-rewrite.example.com/path',
    }));
    client.addErrorObserver((err) => {
      errorCodes.push(err.code);
    });

    const builder = client.get('https://example.com/users');
    const res = await builder.send();

    expect(wasAdapterCalled).toBe(false);
    expect(res.status).toBe(0);
    expect(res.isFailed).toBe(true);
    expect(res.isNetworkError).toBe(false);
    expect(builder.state).toBe('failed');
    expect(builder.error?.code).toBe('interceptor_error');
    expect(builder.error?.cause?.message).toMatch(
      /interceptor rewrote requestURL/i,
    );
    expect(errorCodes).toEqual(['interceptor_error']);
  });

  test('interceptor rewriting requestURL to uppercase-scheme absolute URL remains valid', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/users', () => ({
      status: 200,
      body: { ok: true },
    }));

    const client = new HTTPClient({ adapter });

    client.addRequestInterceptor((request) => ({
      ...request,
      requestURL: 'HTTPS://example.com/users',
    }));

    const builder = client.get('https://example.com/original');
    const res = await builder.send<{ ok: boolean }>();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(builder.error).toBeNull();
  });
});
describe('observational callbacks never change the outcome', () => {
  test.each(['ArrayBuffer', 'Uint8Array'] as const)(
    "a custom adapter's %s body is delivered whole when its memory is transferred during onAttemptEnd",
    async (kind) => {
      const memory = new TextEncoder().encode('payload').buffer;
      const adapter: HTTPAdapter = {
        getType: () => 'node',
        send: (): Promise<AdapterResponse> =>
          Promise.resolve({
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
            body: (kind === 'ArrayBuffer'
              ? memory
              : new Uint8Array(memory)) as Uint8Array,
          }),
      };

      const response = await new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
      })
        .get('/bytes')
        .onAttemptEnd(() => {
          structuredClone(memory, { transfer: [memory] });
        })
        .send();

      expect(memory.byteLength).toBe(0);
      expect(response.status).toBe(200);
      expect(response.isFailed).toBe(false);
      expect(
        new TextDecoder().decode(
          new Uint8Array(response.body as ArrayBuffer | Uint8Array),
        ),
      ).toBe('payload');
    },
  );

  // The rule, in one place. `onUploadProgress`, `onDownloadProgress`, `onAttemptStart` and
  // `onAttemptEnd` exist to *describe* a request, so a bug in one must not be able to
  // decide whether that request succeeded. Two of them could: called bare, a throw from
  // `onAttemptStart`/`onAttemptEnd` escaped into the attempt loop and came back as
  // `status: 0`, and a throwing progress callback was classified as `isNetworkError`. A
  // caller's telemetry bug was reported to them as a network problem, which is worse than
  // silence - silence leaves you looking at your own code.
  //
  // Rejections are covered as well as throws: an `async` hook that rejects slips past any
  // local `try`/`catch`, which is why these go through `safeHandleCallback` rather than a
  // hand-rolled guard.
  const hooks = [
    'onUploadProgress',
    'onDownloadProgress',
    'onAttemptStart',
    'onAttemptEnd',
  ] as const;

  const failures = [
    [
      'throws',
      () => {
        throw new Error('telemetry bug');
      },
    ],
    ['rejects', () => Promise.reject(new Error('telemetry bug'))],
  ] as const;

  for (const hook of hooks) {
    for (const [how, misbehave] of failures) {
      test(`a ${hook} that ${how} leaves the response untouched`, async () => {
        const adapter = new MockAdapter();

        adapter.routes.get('/x', () => ({ status: 200, body: { ok: true } }));

        const client = new HTTPClient({
          adapter,
          baseURL: 'https://x.test',
        });

        const builder = client.get('/x');

        (builder as unknown as Record<string, (fn: unknown) => unknown>)[hook](
          misbehave,
        );

        const response = await builder.send();

        expect(response.status).toBe(200);
        expect(response.isNetworkError).toBe(false);
      });
    }
  }
});

test('303 redirect preserves HEAD', async () => {
  const methods: string[] = [];
  const adapter: HTTPAdapter = {
    getType: () => 'node',
    send: (request): Promise<AdapterResponse> => {
      methods.push(request.method);
      return Promise.resolve<AdapterResponse>(
        methods.length === 1
          ? { status: 303, headers: { location: '/done' }, body: null }
          : { status: 200, headers: {}, body: null },
      );
    },
  };
  const response = await new HTTPClient({
    adapter,
    baseURL: 'http://example.test',
    followRedirects: true,
  })
    .head('/start')
    .send();
  expect(response.status).toBe(200);
  expect(methods).toEqual(['HEAD', 'HEAD']);
});

test('retry interceptor destinations are caller-authorized but redirect destinations remain guarded', async () => {
  const requests: AdapterRequest[] = [];
  const adapter: HTTPAdapter = {
    getType: () => 'node',
    send: (request): Promise<AdapterResponse> => {
      requests.push(request);
      if (requests.length === 1) {
        return Promise.resolve({ status: 503, headers: {}, body: null });
      }
      if (requests.length === 2 || requests.length === 3) {
        return Promise.resolve({
          status: 302,
          headers: {
            location:
              requests.length === 2
                ? 'https://retry.example/next'
                : 'https://redirect.example/',
          },
          body: null,
        });
      }
      return Promise.resolve({ status: 200, headers: {}, body: null });
    },
  };
  const client = new HTTPClient({ adapter, followRedirects: true });
  client.addRequestInterceptor(
    (request) => ({ ...request, requestURL: 'https://retry.example/' }),
    { phases: ['retry'] },
  );
  const response = await client
    .get('https://original.example/')
    .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 })
    .send();
  expect(response.status).toBe(200);
  expect(requests[1].initialURL).toBe('https://retry.example/');
  expect(requests[2].requestURL).toBe('https://retry.example/next');
  expect(requests[2].initialURL).toBe('https://retry.example/');
  expect(requests[3].requestURL).toBe('https://redirect.example/');
  expect(requests[3].initialURL).toBe('https://retry.example/');
});

test.each(['query', 'path', 'fragment', 'origin'] as const)(
  'a %s rewrite on a redirected retry only authorizes a new origin when explicitly changed',
  async (rewrite) => {
    const requests: AdapterRequest[] = [];
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request): Promise<AdapterResponse> => {
        requests.push(request);
        if (requests.length === 1) {
          return Promise.resolve({
            status: 302,
            headers: { location: 'https://attacker.example/resource' },
            body: null,
          });
        }
        return Promise.resolve({
          status: requests.length === 2 ? 503 : 200,
          headers: {},
          body: null,
        });
      },
    };
    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(
      (request) => {
        const url = new URL(request.requestURL);
        if (rewrite === 'query') {
          url.searchParams.set('retry', '2');
        } else if (rewrite === 'path') {
          url.pathname = '/retry';
        } else if (rewrite === 'fragment') {
          url.hash = 'retry';
        } else {
          url.hostname = 'caller-selected.example';
        }
        return { ...request, requestURL: url.href };
      },
      { phases: ['retry'] },
    );
    const response = await client
      .get('https://original.example/')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 })
      .send();
    expect(response.status).toBe(200);
    expect(requests).toHaveLength(3);
    expect(requests[1].initialURL).toBe('https://original.example/');
    // Only a new host is sent where the interceptor rewrote it: on a hop to an origin the
    // caller never chose, a rewrite that keeps the server's host is discarded.
    if (rewrite === 'origin') {
      expect(requests[2].requestURL).not.toBe(requests[1].requestURL);
    } else {
      expect(requests[2].requestURL).toBe(requests[1].requestURL);
    }
    expect(requests[2].initialURL).toBe(
      rewrite === 'origin'
        ? 'https://caller-selected.example/resource'
        : 'https://original.example/',
    );
  },
);

test('redirected GET removes body headers in every casing', async () => {
  const requests: AdapterRequest[] = [];
  const adapter: HTTPAdapter = {
    getType: () => 'node',
    send: (request): Promise<AdapterResponse> => {
      requests.push(request);
      return Promise.resolve<AdapterResponse>(
        requests.length === 1
          ? { status: 302, headers: { location: '/done' }, body: null }
          : { status: 200, headers: {}, body: null },
      );
    },
  };
  const client = new HTTPClient({
    adapter,
    baseURL: 'http://example.test',
    followRedirects: true,
  });
  client.addRequestInterceptor((request) =>
    request.method === 'POST'
      ? {
          ...request,
          headers: {
            ...request.headers,
            'Content-Length': '4',
            'CONTENT-TYPE': 'text/plain',
          },
        }
      : request,
  );
  await client
    .post('/start', {
      headers: { 'Content-Length': '4', 'CONTENT-TYPE': 'text/plain' },
    })
    .text('body')
    .send();
  expect(requests[1].method).toBe('GET');
  expect(
    Object.keys(requests[1].headers).map((key) => key.toLowerCase()),
  ).not.toContain('content-length');
  expect(
    Object.keys(requests[1].headers).map((key) => key.toLowerCase()),
  ).not.toContain('content-type');
});

test('redirects inherit the actual retry request, including credentials and method', async () => {
  const sent: AdapterRequest[] = [];
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: (request): Promise<AdapterResponse> => {
      sent.push(request);
      return Promise.resolve<AdapterResponse>(
        sent.length === 1
          ? { status: 503, headers: {}, body: null }
          : sent.length === 2
            ? { status: 307, headers: { location: '/next' }, body: null }
            : { status: 200, headers: {}, body: null },
      );
    },
  };
  const client = new HTTPClient({ adapter, followRedirects: true });
  client.addRequestInterceptor(
    (request) => ({
      ...request,
      headers: { ...request.headers, authorization: 'host-a-secret' },
    }),
    { phases: ['initial'] },
  );
  client.addRequestInterceptor(
    (request) => ({
      ...request,
      requestURL: 'https://b.example/retry',
      method: 'POST',
      body: 'retry-body',
      headers: { ...request.headers, authorization: 'host-b-secret' },
    }),
    { phases: ['retry'] },
  );
  await client
    .get('https://a.example/start')
    .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 })
    .send();
  expect(sent).toHaveLength(3);
  expect(sent[2].requestURL).toBe('https://b.example/next');
  expect(sent[2].headers.authorization).toBe('host-b-secret');
  expect(sent[2].method).toBe('POST');
  expect(sent[2].body).toBe('retry-body');
});

test.each([false, true])(
  'review regression: redirected retry clears inherited wire headers (shouldRefresh=%s)',
  async (shouldRefresh) => {
    const requests: AdapterRequest[] = [];
    const adapter: HTTPAdapter = {
      getType: () => 'node',
      send: (request): Promise<AdapterResponse> => {
        requests.push(request);
        return Promise.resolve<AdapterResponse>(
          requests.length === 1
            ? {
                status: 302,
                body: null,
                headers: { location: '/next' },
                effectiveRequestHeaders: {
                  ...request.headers,
                  host: 'original.example',
                  authorization: 'Basic ORIGINAL_SECRET',
                },
              }
            : {
                status: requests.length === 2 ? 503 : 200,
                headers: {},
                body: null,
              },
        );
      },
    };
    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addRequestInterceptor(
      (request) => ({
        ...request,
        requestURL: 'https://other.example/retry',
        headers: shouldRefresh
          ? { ...request.headers, authorization: 'Bearer refreshed' }
          : request.headers,
      }),
      { phases: ['retry'] },
    );
    const response = await client
      .get('https://user:password@original.example/')
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 })
      .send();
    expect(response.status).toBe(200);
    expect(requests).toHaveLength(3);
    expect(requests[1].headers.authorization).toBeUndefined();
    expect(requests[2].headers.host).toBeUndefined();
    if (shouldRefresh) {
      expect(requests[2].headers.authorization).toBe('Bearer refreshed');
    } else {
      expect(requests[2].headers.authorization).toBeUndefined();
    }
  },
);

test.each([false, true])(
  'failover retry preserves caller credentials (redirected=%s)',
  async (isRedirected) => {
    const requests: AdapterRequest[] = [];
    const client = new HTTPClient({
      followRedirects: true,
      adapter: {
        getType: () => 'node',
        send: (request): Promise<AdapterResponse> => {
          requests.push(request);
          return Promise.resolve<AdapterResponse>(
            isRedirected && requests.length === 1
              ? {
                  status: 302,
                  headers: { location: '/next' },
                  body: null,
                  effectiveRequestHeaders: {
                    ...request.headers,
                    host: 'api.example',
                  },
                }
              : {
                  status:
                    requests.length === (isRedirected ? 2 : 1) ? 503 : 200,
                  headers: {},
                  body: null,
                },
          );
        },
      },
    });
    client.addRequestInterceptor(
      (request) => ({ ...request, requestURL: 'https://mirror.example/x' }),
      { phases: ['retry'] },
    );
    const response = await client
      .get('https://api.example/x')
      .headers({ Authorization: 'Bearer tok', 'X-Api-Key': 'k' })
      .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 })
      .send();
    expect(response.status).toBe(200);
    expect(requests.at(-1)?.headers).toMatchObject({
      authorization: 'Bearer tok',
      'x-api-key': 'k',
    });
    expect(requests.at(-1)?.headers.host).toBeUndefined();
  },
);

test('a redirect hop NodeAdapter refuses before sending any of it is reported as one an interceptor refuses', async () => {
  const { NodeAdapter } = await import('./adapters/node-adapter');
  const origin = Bun.serve({
    port: 0,
    fetch: (request) =>
      new Response(null, {
        status: 302,
        headers: {
          location:
            new URL(request.url).pathname === '/start'
              ? '/mid'
              : 'http://127.0.0.1:0/next',
        },
      }),
  });
  try {
    const run = async (path: string, refusedBy: 'adapter' | 'interceptor') => {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        followRedirects: true,
      });
      if (refusedBy === 'interceptor') {
        client.addRequestInterceptor(
          (request) => {
            if (request.requestURL.includes(':0/')) {
              throw new Error('refused');
            }
            return request;
          },
          { phases: ['redirect'] },
        );
      }
      const builder = client.get(new URL(path, origin.url).href);
      const response = await builder.send();
      return {
        requestURL: response.requestURL,
        redirectHistory: response.redirectHistory,
        wasRedirectDetected: response.wasRedirectDetected,
        wasRedirectFollowed: response.wasRedirectFollowed,
        detectedRedirectURL: response.detectedRedirectURL,
        errorWasRedirectFollowed: builder.error?.wasRedirectFollowed,
        code: builder.error?.code,
      };
    };

    // Its only hop: nothing was followed, and the target it named is kept.
    const oneHop = await run('/mid', 'adapter');
    expect(oneHop.code).toBe('adapter_error');
    expect(oneHop.wasRedirectDetected).toBe(true);
    expect(oneHop.wasRedirectFollowed).toBe(false);
    expect(oneHop.errorWasRedirectFollowed).toBe(false);
    expect(oneHop.detectedRedirectURL).toBe('http://127.0.0.1:0/next');

    for (const path of ['/mid', '/start']) {
      const { code: adapterCode, ...byAdapter } = await run(path, 'adapter');
      const { code: interceptorCode, ...byInterceptor } = await run(
        path,
        'interceptor',
      );
      expect(adapterCode).toBe('adapter_error');
      expect(interceptorCode).toBe('interceptor_error');
      expect(byAdapter).toEqual(byInterceptor);
    }
  } finally {
    await origin.stop(true);
  }
});

test('a redirect hop MockAdapter refuses before its route runs is detected, not followed', async () => {
  const adapter = new MockAdapter();
  adapter.routes.get('/start', () => ({
    status: 302,
    headers: { location: 'https://api.test:0/next' },
  }));
  const client = new HTTPClient({
    adapter,
    baseURL: 'https://api.test',
    followRedirects: true,
  });
  const builder = client.get('/start');
  const response = await builder.send();

  expect(builder.error?.code).toBe('adapter_error');
  expect(response.wasRedirectDetected).toBe(true);
  expect(response.wasRedirectFollowed).toBe(false);
  expect(response.detectedRedirectURL).toBe('https://api.test:0/next');
});

test('a redirect hop a cancel ends before the built-in adapter sends any of it is detected, not followed', async () => {
  const adapter = new MockAdapter();
  let targetCalls = 0;
  adapter.routes.post('/start', () => ({
    status: 307,
    headers: { location: '/next' },
  }));
  adapter.routes.post('/next', () => {
    targetCalls++;
    return { status: 200 };
  });
  const client = new HTTPClient({
    adapter,
    baseURL: 'https://api.test',
    followRedirects: true,
  });
  const builder = client
    .post('/start')
    .body('body')
    .onUploadProgress((event) => {
      // The hop's own first upload report, before its route runs.
      if (event.hopNumber === 1 && event.progress === 0) {
        builder.cancel('stop');
      }
    });
  const response = await builder.send();

  expect(targetCalls).toBe(0);
  expect(response.isCanceled).toBe(true);
  expect(response.wasRedirectDetected).toBe(true);
  expect(response.wasRedirectFollowed).toBe(false);
  expect(response.detectedRedirectURL).toBe('https://api.test/next');
});

test("a redirect hop the runtime's fetch refuses to dispatch is detected, not followed", async () => {
  const { FetchAdapter } = await import('./adapters/fetch-adapter');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    return url.endsWith('/start')
      ? Promise.resolve(
          new Response(null, { status: 302, headers: { location: '/next' } }),
        )
      : Promise.reject(
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('invalid connection header'), {
              code: 'UND_ERR_INVALID_ARG',
            }),
          }),
        );
  }) as typeof fetch;
  try {
    const client = new HTTPClient({
      adapter: new FetchAdapter(),
      baseURL: 'https://api.test',
      followRedirects: true,
    });
    const builder = client.get('/start');
    const response = await builder.send();

    expect(builder.error?.code).toBe('adapter_error');
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.wasRedirectFollowed).toBe(false);
    expect(response.detectedRedirectURL).toBe('https://api.test/next');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a redirect hop whose every attempt failed before the built-in adapter sent any of it is detected, not followed', async () => {
  const { NodeAdapter } = await import('./adapters/node-adapter');
  const origin = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://127.0.0.1:1/next' },
      }),
  });
  let isCAUnreadable = false;
  const config = {
    get ca(): undefined {
      if (isCAUnreadable) {
        throw new Error('ca unreadable');
      }
      return undefined;
    },
  };
  const adapter = new NodeAdapter(config);
  isCAUnreadable = true;
  try {
    for (const retries of [0, 1]) {
      const client = new HTTPClient({ adapter, followRedirects: true });
      const builder = client.get(new URL('/start', origin.url).href);
      if (retries > 0) {
        builder.retryPolicy({
          strategy: 'fixed',
          maxRetryAttempts: retries,
          delayMS: 1,
        });
      }
      const response = await builder.send();

      expect(builder.error?.code).toBe('adapter_error');
      expect(builder.error?.cause?.message).toBe('ca unreadable');
      expect(response.wasRedirectDetected).toBe(true);
      expect(response.wasRedirectFollowed).toBe(false);
      expect(response.detectedRedirectURL).toBe('https://127.0.0.1:1/next');
    }
  } finally {
    await origin.stop(true);
  }
});

test('a redirect hop whose failed attempt sent none of it is reported detected, not followed, to the retry error observer and when canceled in the backoff', async () => {
  const { NodeAdapter } = await import('./adapters/node-adapter');
  const origin = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://127.0.0.1:1/next' },
      }),
  });
  let isCAUnreadable = false;
  const adapter = new NodeAdapter({
    get ca(): undefined {
      if (isCAUnreadable) {
        throw new Error('ca unreadable');
      }
      return undefined;
    },
  });
  isCAUnreadable = true;
  try {
    for (const isCanceledInBackoff of [false, true]) {
      const client = new HTTPClient({ adapter, followRedirects: true });
      const observed: Array<{
        phase: string;
        wasRedirectFollowed: boolean;
        detectedRedirectURL: string | undefined;
      }> = [];
      client.addErrorObserver(
        (error, _request, phase) => {
          observed.push({
            phase: phase.type,
            wasRedirectFollowed: error.wasRedirectFollowed,
            detectedRedirectURL: error.detectedRedirectURL,
          });
        },
        { phases: ['retry', 'final'] },
      );
      const builder = client
        .get(new URL('/start', origin.url).href)
        .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 50 });
      if (isCanceledInBackoff) {
        builder.onAttemptEnd((event) => {
          if (event.willRetry) {
            builder.cancel('stop');
          }
        });
      }
      const response = await builder.send();

      expect(response.isCanceled).toBe(isCanceledInBackoff);
      expect(response.wasRedirectDetected).toBe(true);
      expect(response.wasRedirectFollowed).toBe(false);
      expect(response.detectedRedirectURL).toBe('https://127.0.0.1:1/next');
      if (!isCanceledInBackoff) {
        expect(observed[0]).toEqual({
          phase: 'retry',
          wasRedirectFollowed: false,
          detectedRedirectURL: 'https://127.0.0.1:1/next',
        });
      }
    }
  } finally {
    await origin.stop(true);
  }
});

test('a redirect hop MockAdapter answers with its own 404 counts as followed, as a route that answers it does', async () => {
  for (const hasRoute of [false, true]) {
    const adapter = new MockAdapter({ defaultDelay: 50 });
    adapter.routes.get('/start', () => ({
      status: 302,
      headers: { location: '/missing' },
      delay: 0,
    }));
    if (hasRoute) {
      adapter.routes.get('/missing', () => ({ status: 404 }));
    }
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://api.test',
      followRedirects: true,
    });
    const builder = client.get('/start');
    const sending = builder.send();
    // Canceled while the hop's answer is delayed, after the mock chose it.
    setTimeout(() => builder.cancel('stop'), 25);
    const response = await sending;

    expect(response.isCanceled).toBe(true);
    expect(response.wasRedirectFollowed).toBe(true);
  }
});

test("a redirect hop the runtime's fetch refuses to dispatch as it is canceled is detected, not followed", async () => {
  const { FetchAdapter } = await import('./adapters/fetch-adapter');
  const originalFetch = globalThis.fetch;
  let builder: ReturnType<HTTPClient['get']>;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/start')) {
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: '/next' } }),
      );
    }
    // Canceled in the same turn the runtime refuses to dispatch it.
    builder.cancel('stop');
    return Promise.reject(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('invalid connection header'), {
          code: 'UND_ERR_INVALID_ARG',
        }),
      }),
    );
  }) as typeof fetch;
  try {
    const client = new HTTPClient({
      adapter: new FetchAdapter(),
      baseURL: 'https://api.test',
      followRedirects: true,
    });
    builder = client.get('/start');
    const response = await builder.send();

    expect(response.isCanceled).toBe(true);
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.wasRedirectFollowed).toBe(false);
    expect(response.detectedRedirectURL).toBe('https://api.test/next');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a redirect hop canceled with an error a fetch refusal carries is still followed once the runtime's fetch has it", async () => {
  const { FetchAdapter } = await import('./adapters/fetch-adapter');
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  // The caller's reason: an error some other request was refused with.
  const reason = new TypeError('fetch failed', {
    cause: Object.assign(new Error('bad port'), {
      code: 'UND_ERR_INVALID_ARG',
    }),
  });
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/start')) {
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: '/next' } }),
      );
    }
    // Sent, then canceled: rejected with the signal's reason as given.
    controller.abort(reason);
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the signal's reason, as `fetch` rejects with it
    return Promise.reject(init?.signal?.reason);
  }) as typeof fetch;
  try {
    const client = new HTTPClient({
      adapter: new FetchAdapter(),
      baseURL: 'https://api.test',
      followRedirects: true,
    });
    const builder = client.get('/start').signal(controller.signal);
    const response = await builder.send();

    expect(response.isCanceled).toBe(true);
    expect(response.wasRedirectFollowed).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test.each([false, true])(
  'Node redirect retry regenerates Host (absolute=%s)',
  async (isAbsolute) => {
    const { NodeAdapter } = await import('./adapters/node-adapter');
    const received: Array<string | null> = [];
    const mirror = Bun.serve({
      port: 0,
      fetch: (request) => {
        received.push(request.headers.get('host'));
        return new Response('ok');
      },
    });
    const origin = Bun.serve({
      port: 0,
      fetch: (request) => {
        received.push(request.headers.get('host'));
        return new URL(request.url).pathname === '/start'
          ? new Response(null, {
              status: 302,
              headers: {
                location: isAbsolute
                  ? `${new URL(request.url).origin}/next`
                  : '/next',
              },
            })
          : new Response(null, { status: 503 });
      },
    });
    try {
      const client = new HTTPClient({
        adapter: new NodeAdapter(),
        followRedirects: true,
      });
      client.addRequestInterceptor(
        (request) => ({ ...request, requestURL: mirror.url.href }),
        { phases: ['retry'] },
      );
      const response = await client
        .get(new URL('/start', origin.url).href)
        .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 })
        .send();
      expect(response.status).toBe(200);
      expect(received).toEqual([
        origin.url.host,
        origin.url.host,
        mirror.url.host,
      ]);
    } finally {
      await origin.stop(true);
      await mirror.stop(true);
    }
  },
);

test('requestBodySettled uses one then read and observes the captured settlement', async () => {
  let reads = 0;
  const failure = new Error('upload failed');
  const settled = {
    get then() {
      if (++reads > 1) {
        return undefined;
      }
      return (resolve: (value: Error) => void): void => {
        resolve(failure);
      };
    },
  } as unknown as Promise<Error | undefined>;
  const adapter: HTTPAdapter = {
    getType: () => 'node',
    send: () =>
      Promise.resolve({
        status: 200,
        headers: {},
        body: null,
        requestBodySettled: settled,
      }),
  };
  const client = new HTTPClient({ adapter });
  const response = await client.get('https://example.com').send();
  expect(response.status).toBe(200);
  expect((await response.requestBodySettled)?.cause).toBe(failure);
  expect(reads).toBe(1);
});

test('a wrapped upload failure stays fulfilled when Error.prototype.name is nonwritable', async () => {
  const original = Object.getOwnPropertyDescriptor(Error.prototype, 'name');
  if (original === undefined) {
    throw new Error('Error.prototype.name descriptor missing');
  }
  const uploadFailure = new Error('upload failed');
  Object.defineProperty(uploadFailure, 'then', {
    get() {
      throw new Error('refused then lookup');
    },
  });
  Object.defineProperty(uploadFailure, 'name', { value: 'UploadError' });
  const adapter: HTTPAdapter = {
    getType: () => 'node',
    send: () =>
      Promise.resolve({
        status: 200,
        headers: {},
        body: null,
        requestBodySettled: Promise.reject(uploadFailure),
      }),
  };
  Object.defineProperty(Error.prototype, 'name', {
    ...original,
    writable: false,
  });
  try {
    const response = await new HTTPClient({
      adapter,
      baseURL: 'http://example.test',
    })
      .post('/upload')
      .json({ value: 1 })
      .send();
    const reported = await response.requestBodySettled;
    expect(reported?.name).toBe('UploadError');
    expect(reported?.cause).toBe(uploadFailure);
    expect(reported?.message).toBe('upload failed');
  } finally {
    Object.defineProperty(Error.prototype, 'name', original);
  }
});

test('a throwing effectiveRequestHeaders getter on an answered response is treated as absent', async () => {
  let sends = 0;
  const adapter: HTTPAdapter = {
    getType: () => 'node',
    send: () => {
      sends++;
      const raw = { status: 200, headers: {}, body: null };
      Object.defineProperty(raw, 'effectiveRequestHeaders', {
        enumerable: true,
        get() {
          throw new Error('wire record unreadable');
        },
      });
      return Promise.resolve(raw as AdapterResponse);
    },
  };
  const request = new HTTPClient({ adapter }).get('https://example.com/');
  const response = await request.send();

  expect(sends).toBe(1);
  expect(response.status).toBe(200);
  expect(request.error).toBeNull();
});

test('a retryable answer whose body cannot be decoded ends its attempt once', async () => {
  // Building the retry's response decodes the body. A body that is not bytes throws
  // there, before `onAttemptEnd` announces a retry, so the attempt is reported once, as
  // not retrying.
  let sends = 0;
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: () => {
      sends++;
      return Promise.resolve({
        status: 503,
        headers: { 'content-type': 'text/plain' },
        body: { notBytes: true } as unknown as Uint8Array,
      });
    },
  };
  const ends: Array<{ willRetry: boolean; status: number }> = [];
  const request = new HTTPClient({
    adapter,
    retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
  })
    .get('https://example.com/')
    .onAttemptEnd((event) => {
      ends.push({ willRetry: event.willRetry, status: event.status });
    });
  await request.send();

  expect(sends).toBe(1);
  expect(ends).toEqual([{ willRetry: false, status: 503 }]);
  expect(request.error?.code).toBe('adapter_error');
});

test('an interceptor request carrying cancel: false is sent, not canceled', async () => {
  const sent: string[] = [];
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: (request: AdapterRequest) => {
      sent.push(request.requestURL);
      return Promise.resolve({ status: 200, headers: {}, body: null });
    },
  };
  const client = new HTTPClient({ adapter });
  client.addRequestInterceptor((request) => ({
    ...request,
    requestURL: 'https://example.com/rewritten',
    cancel: false,
  }));
  const request = client.get('https://example.com/');
  const response = await request.send();

  expect(response.isCanceled).toBe(false);
  expect(response.status).toBe(200);
  expect(sent).toEqual(['https://example.com/rewritten']);
});

describe('an answered response whose body cannot be decoded', () => {
  // The body is decoded where it is used: inside the attempt when a retry is planned,
  // and otherwise when the final or redirect-observer response is built, after
  // `onAttemptEnd` has reported the attempt. Either way the request ends as the
  // answered response's adapter_error, keeping its status and headers.
  function undecodableAdapter(
    status: number,
    extraHeaders: Record<string, string> = {},
    redirectFields: Partial<AdapterResponse> = {},
  ): HTTPAdapter & { sends: number } {
    const adapter = {
      sends: 0,
      getType: () => 'mock' as const,
      send: () => {
        adapter.sends++;
        return Promise.resolve({
          status,
          headers: { 'content-type': 'text/plain', ...extraHeaders },
          body: { notBytes: true } as unknown as Uint8Array,
          ...redirectFields,
        });
      },
    };
    return adapter;
  }

  test.each([200, 503])(
    'a %d with no retry planned keeps its status and headers',
    async (status) => {
      const adapter = undecodableAdapter(status);
      const statuses: number[] = [];
      const request = new HTTPClient({ adapter })
        .get('https://example.com/')
        .onAttemptEnd((event) => {
          statuses.push(event.status);
        });
      const response = await request.send();

      expect(adapter.sends).toBe(1);
      expect(request.error?.code).toBe('adapter_error');
      expect(response.status).toBe(status);
      expect(response.headers['content-type']).toBe('text/plain');
      expect(response.isFailed).toBe(true);
      expect(statuses).toEqual([status]);
    },
  );

  test('a 3xx not followed keeps where it pointed', async () => {
    const adapter = undecodableAdapter(
      302,
      { location: '/next' },
      {
        wasRedirectDetected: true,
        detectedRedirectURL: 'https://example.com/next',
      },
    );
    const request = new HTTPClient({
      adapter,
      followRedirects: false,
    }).get('https://example.com/');
    const response = await request.send();

    expect(adapter.sends).toBe(1);
    // Ended at the redirect, as one with a readable body is: its body is never delivered.
    expect(request.error?.code).toBe('redirect_disabled');
    expect(response.status).toBe(0);
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://example.com/next');
  });
});

test('an unreadable 3xx keeps its redirect target on the adapter_error response', async () => {
  const jar = new CookieJar();
  const refusal = spyOn(jar, 'processResponseHeaders').mockImplementation(
    () => {
      throw new Error('jar refused');
    },
  );
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: () =>
      Promise.resolve({
        status: 302,
        headers: { location: '/next', 'set-cookie': ['a=b'] },
        body: null,
        wasRedirectDetected: true,
        detectedRedirectURL: 'https://example.com/next',
      }),
  };
  try {
    const request = new HTTPClient({ adapter, cookieJar: jar }).get(
      'https://example.com/',
    );
    const response = await request.send();

    expect(request.error?.code).toBe('adapter_error');
    expect(response.status).toBe(302);
    expect(response.wasRedirectDetected).toBe(true);
    expect(response.detectedRedirectURL).toBe('https://example.com/next');
  } finally {
    refusal.mockRestore();
  }
});

test('an interceptor cancel reason that is not a string is dropped', async () => {
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: () => Promise.resolve({ status: 200, headers: {}, body: null }),
  };
  const client = new HTTPClient({ adapter });
  client.addRequestInterceptor(() => ({
    cancel: true as const,
    reason: 42 as unknown as string,
  }));
  const request = client.get('https://example.com/');
  const response = await request.send();

  expect(response.isCanceled).toBe(true);
  expect(request.error?.cancelReason).toBeUndefined();
});

describe('a redirect whose body is no body', () => {
  // A redirect's body is never delivered, followed or not, so one that is neither bytes
  // nor a string is read as the bodiless 3xx it is followed or refused as, as an
  // oversized or undecodable body is: a browser never shows it.
  function redirectThenOK(
    body: unknown,
  ): HTTPAdapter & { requestURLs: string[] } {
    const adapter = {
      requestURLs: [] as string[],
      getType: () => 'mock' as const,
      send: (request: AdapterRequest) => {
        adapter.requestURLs.push(request.requestURL);
        return Promise.resolve<AdapterResponse>(
          adapter.requestURLs.length === 1
            ? {
                status: 302,
                headers: { 'content-type': 'text/html', location: '/next' },
                body: body as Uint8Array,
              }
            : { status: 200, headers: {}, body: null },
        );
      },
    };
    return adapter;
  }

  test.each([
    ['a plain object', { notBytes: true }],
    ['a Blob', new Blob(['moved'])],
  ])('with %s, is followed when redirects are on', async (_name, body) => {
    const adapter = redirectThenOK(body);
    const bodies: unknown[] = [];
    const client = new HTTPClient({ adapter, followRedirects: true });
    client.addResponseObserver(
      (response) => {
        bodies.push(response.body);
      },
      { phases: ['redirect'] },
    );
    const request = client.get('https://example.com/');
    const response = await request.send();

    expect(adapter.requestURLs).toEqual([
      'https://example.com/',
      'https://example.com/next',
    ]);
    expect(request.error).toBeNull();
    expect(response.status).toBe(200);
    expect(response.wasRedirectFollowed).toBe(true);
    // The redirect-phase observer sees the bodiless 3xx it was followed as.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toBeNull();
  });

  test.each([
    ['a plain object', { notBytes: true }],
    ['a Blob', new Blob(['moved'])],
  ])(
    'with %s, ends as redirect_disabled with redirects off',
    async (_name, body) => {
      const adapter = redirectThenOK(body);
      const request = new HTTPClient({ adapter, followRedirects: false }).get(
        'https://example.com/',
      );
      const response = await request.send();

      expect(adapter.requestURLs).toHaveLength(1);
      expect(request.error?.code).toBe('redirect_disabled');
      expect(response.status).toBe(0);
      expect(response.detectedRedirectURL).toBe('https://example.com/next');
    },
  );

  test('past maxRedirects, ends as the redirect limit, as an oversized body does', async () => {
    let sends = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: () => {
        sends++;
        return Promise.resolve<AdapterResponse>(
          sends === 1
            ? { status: 302, headers: { location: '/a' }, body: null }
            : {
                status: 302,
                headers: { location: '/b', 'content-type': 'text/plain' },
                body: { notBytes: true } as unknown as Uint8Array,
              },
        );
      },
    };
    const request = new HTTPClient({
      adapter,
      followRedirects: true,
      maxRedirects: 1,
    }).get('https://example.com/');
    await request.send();

    expect(sends).toBe(2);
    expect(request.error?.code).toBe('redirect_loop');
  });
});

test('an AbortError thrown while reading an answered response is an adapter_error, not a cancel', async () => {
  // Neither the request nor the attempt was aborted, so the answer stands: it is the
  // adapter_error of an answered response, keeping its status and headers.
  const jar = new CookieJar();
  const refusal = spyOn(jar, 'processResponseHeaders').mockImplementation(
    () => {
      throw new DOMException('read aborted', 'AbortError');
    },
  );
  let sends = 0;
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: () => {
      sends++;
      return Promise.resolve({
        status: 200,
        headers: { 'x-answer': 'yes' },
        body: null,
      });
    },
  };
  const statuses: number[] = [];
  try {
    const request = new HTTPClient({
      adapter,
      cookieJar: jar,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
    })
      .get('https://example.com/')
      .onAttemptEnd((event) => {
        statuses.push(event.status);
      });
    const response = await request.send();

    expect(sends).toBe(1);
    expect(request.error?.code).toBe('adapter_error');
    expect(response.isCanceled).toBe(false);
    expect(response.status).toBe(200);
    expect(response.headers['x-answer']).toBe('yes');
    expect(statuses).toEqual([200]);
  } finally {
    refusal.mockRestore();
  }
});

describe('redirect fields agree whether the answer is read, undecodable or refused by the jar', () => {
  // One rule on every path: a resolved response reports its adapter's own fields, as a
  // healthy one always has.
  const cases = [
    {
      name: '302 without Location, no adapter fields',
      // Followed, so the response is built from the answer rather than refused.
      shouldFollowRedirects: true,
      status: 302,
      headers: {} as Record<string, string>,
      fields: {} as Partial<AdapterResponse>,
    },
    {
      name: '200 with Location, adapter says no redirect',
      shouldFollowRedirects: false,
      status: 200,
      headers: { location: '/x' },
      fields: { wasRedirectDetected: false },
    },
    {
      name: '302 with Location, adapter fields',
      shouldFollowRedirects: false,
      status: 302,
      headers: { location: '/next' },
      fields: {
        wasRedirectDetected: true,
        detectedRedirectURL: 'https://example.com/next',
      },
    },
  ];

  test.each(cases)(
    '$name',
    async ({ shouldFollowRedirects, status, headers, fields }) => {
      const observed: Array<[boolean, string | undefined]> = [];

      for (const mode of ['healthy', 'undecodable', 'jar'] as const) {
        const jar = new CookieJar();
        const refusal = spyOn(jar, 'processResponseHeaders');
        if (mode === 'jar') {
          refusal.mockImplementation(() => {
            throw new Error('jar refused');
          });
        }
        const adapter: HTTPAdapter = {
          getType: () => 'mock',
          send: () =>
            Promise.resolve({
              status,
              headers: { 'content-type': 'text/plain', ...headers },
              body:
                mode === 'undecodable'
                  ? ({ notBytes: true } as unknown as Uint8Array)
                  : new TextEncoder().encode('ok'),
              ...fields,
            }),
        };
        try {
          const request = new HTTPClient({
            adapter,
            cookieJar: jar,
            followRedirects: shouldFollowRedirects,
          }).get('https://example.com/');
          const response = await request.send();
          observed.push([
            response.wasRedirectDetected,
            response.detectedRedirectURL,
          ]);
        } finally {
          refusal.mockRestore();
        }
      }

      expect(observed[1]).toEqual(observed[0]);
      expect(observed[2]).toEqual(observed[0]);
    },
  );
});

test('a 3xx with Location the client follows is reported to redirect-phase observers as detected, with the target it follows, even where the adapter said otherwise', async () => {
  let hop = 0;
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: () =>
      Promise.resolve<AdapterResponse>(
        ++hop === 1
          ? {
              status: 302,
              headers: { location: '/next' },
              body: null,
              wasRedirectDetected: false,
              // A stale target: the one reported is the one the client follows.
              detectedRedirectURL: 'https://example.test/old',
            }
          : { status: 200, headers: {}, body: null },
      ),
  };
  const client = new HTTPClient({
    adapter,
    baseURL: 'https://example.test',
    followRedirects: true,
  });
  const observed: Array<[boolean, string | undefined]> = [];
  client.addResponseObserver(
    (response) => {
      observed.push([
        response.wasRedirectDetected,
        response.detectedRedirectURL,
      ]);
    },
    { phases: ['redirect'] },
  );

  const response = await client.get('/start').send();

  expect(response.status).toBe(200);
  expect(hop).toBe(2);
  expect(observed).toEqual([[true, 'https://example.test/next']]);
});

test.each([
  ['names no target', undefined],
  ['names its target as a URL object', new URL('https://example.test/next')],
  ['names as an empty string', ''],
  ['names as HTTP whitespace alone', ' \t'],
])(
  'a 3xx the adapter says it detected but whose target it %s reports the Location target the client follows',
  async (_label, target) => {
    let hop = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: () =>
        Promise.resolve<AdapterResponse>(
          ++hop === 1
            ? ({
                status: 302,
                headers: { location: '/next' },
                body: null,
                wasRedirectDetected: true,
                detectedRedirectURL: target,
              } as unknown as AdapterResponse)
            : { status: 200, headers: {}, body: null },
        ),
    };
    const client = new HTTPClient({
      adapter,
      baseURL: 'https://example.test',
      followRedirects: true,
    });
    const observed: Array<[boolean, string | undefined]> = [];
    client.addResponseObserver(
      (response) => {
        observed.push([
          response.wasRedirectDetected,
          response.detectedRedirectURL,
        ]);
      },
      { phases: ['redirect'] },
    );

    const response = await client.get('/start').send();

    expect(response.status).toBe(200);
    expect(hop).toBe(2);
    expect(observed).toEqual([[true, 'https://example.test/next']]);
  },
);

test('a hop after a followed 3xx whose body is invalid keeps the earlier hop upload outcome', async () => {
  const failure = new Error('upload cut');
  let sends = 0;
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: () => {
      sends++;
      return Promise.resolve<AdapterResponse>(
        sends === 1
          ? {
              status: 302,
              headers: { location: '/b' },
              body: null,
              requestBodySettled: Promise.resolve(failure),
            }
          : {
              status: 200,
              headers: { 'content-type': 'text/plain' },
              body: { notBytes: true } as unknown as Uint8Array,
            },
      );
    },
  };
  const request = new HTTPClient({ adapter, followRedirects: true })
    .post('https://example.com/a')
    .json({ a: 1 });
  const response = await request.send();

  expect(sends).toBe(2);
  expect(request.error?.code).toBe('adapter_error');
  expect((await response.requestBodySettled)?.cause).toBe(failure);
});

test('a cookie jar that throws ends the request as an adapter_error naming the jar', async () => {
  const jar = new CookieJar();
  const jarFailure = new Error('jar refused');
  const refusal = spyOn(jar, 'processResponseHeaders').mockImplementation(
    () => {
      throw jarFailure;
    },
  );
  let sends = 0;
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: () => {
      sends++;
      return Promise.resolve({
        status: 201,
        headers: { 'set-cookie': ['a=b'], 'x-answer': 'yes' },
        body: null,
      });
    },
  };
  try {
    const request = new HTTPClient({
      adapter,
      cookieJar: jar,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
    }).get('https://example.com/');
    const response = await request.send();

    expect(sends).toBe(1);
    expect(request.error?.code).toBe('adapter_error');
    expect(request.error?.message).toBe(
      'Cookie jar failed to process response headers',
    );
    expect(request.error?.cause).toBe(jarFailure);
    expect(response.status).toBe(201);
    expect(response.headers['x-answer']).toBe('yes');
  } finally {
    refusal.mockRestore();
  }
});

test('a cookie jar that throws on a stream aborted after headers ends as the jar adapter_error', async () => {
  // The headers arrived before the body was cut short, so the jar is handed them from
  // the throw. A jar failure there escaped as `request_setup_error` with status 0.
  const jar = new CookieJar();
  const jarFailure = new Error('jar refused');
  const refusal = spyOn(jar, 'processResponseHeaders').mockImplementation(
    () => {
      throw jarFailure;
    },
  );
  let sends = 0;
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: (): Promise<AdapterResponse> => {
      sends++;
      return Promise.reject(
        Object.assign(new Error('terminated'), {
          [RESPONSE_STREAM_ABORT_FLAG]: true,
          [STREAM_ABORT_STATUS_KEY]: 200,
          [STREAM_ABORT_HEADERS_KEY]: {
            'set-cookie': ['a=b'],
            'x-answer': 'yes',
          },
        }),
      );
    },
  };
  const statuses: number[] = [];
  try {
    const request = new HTTPClient({
      adapter,
      cookieJar: jar,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 0 },
    })
      .get('https://example.com/')
      .onAttemptEnd((event) => {
        statuses.push(event.status);
      });
    const response = await request.send();

    expect(sends).toBe(1);
    expect(request.error?.code).toBe('adapter_error');
    expect(request.error?.message).toBe(
      'Cookie jar failed to process response headers',
    );
    expect(request.error?.cause).toBe(jarFailure);
    expect(response.status).toBe(200);
    expect(response.headers['x-answer']).toBe('yes');
    expect(response.isFailed).toBe(true);
    expect(statuses).toEqual([200]);
  } finally {
    refusal.mockRestore();
  }
});

describe('a redirect hop the cookie jar fails before it goes out', () => {
  test("is handed to the error observers without the previous request's credentials", async () => {
    class FailingJar extends CookieJar {
      public override getCookieHeaderString(url: string): string {
        if (url.includes('b.test')) {
          throw new Error('jar down');
        }
        return super.getCookieHeaderString(url);
      }
    }

    let sends = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> => {
        sends++;
        return Promise.resolve({
          status: 307,
          headers: { location: 'https://b.test/x' },
          body: null,
        });
      },
    };
    const client = new HTTPClient({
      adapter,
      followRedirects: true,
      cookieJar: new FailingJar(),
    });
    const observed: Array<{ url: string; headers: Record<string, unknown> }> =
      [];
    client.addErrorObserver(
      (_error, request) => {
        observed.push({ url: request.requestURL, headers: request.headers });
      },
      { hosts: ['b.test'] },
    );

    const builder = client
      .post('https://a.test/start')
      .headers({ authorization: 'Bearer secret-for-a', 'x-api-key': 'k-a' })
      .json({ ok: true });
    await builder.send();

    expect(builder.error?.code).toBe('request_setup_error');
    expect(sends).toBe(1);
    expect(observed).toHaveLength(1);
    expect(observed[0].url).toBe('https://b.test/x');
    expect(observed[0].headers).not.toHaveProperty('authorization');
    expect(observed[0].headers).not.toHaveProperty('x-api-key');
  });

  test("rewritten by a redirect interceptor to another origin, is reported without that URL's userinfo", async () => {
    class FailingJar extends CookieJar {
      public override getCookieHeaderString(url: string): string {
        if (url.includes('c.test')) {
          throw new Error('jar down');
        }
        return super.getCookieHeaderString(url);
      }
    }

    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          headers: { location: 'https://b.test/x' },
          body: null,
        }),
    };
    const client = new HTTPClient({
      adapter,
      followRedirects: true,
      cookieJar: new FailingJar(),
    });
    client.addRequestInterceptor(
      (request) => ({ ...request, requestURL: 'https://u:p@c.test/x' }),
      { phases: ['redirect'] },
    );
    const observedURLs: string[] = [];
    client.addErrorObserver((_error, request) => {
      observedURLs.push(request.requestURL);
    });

    const builder = client.get('https://a.test/start');
    const response = await builder.send();

    expect(builder.error?.code).toBe('request_setup_error');
    expect(response.requestURL).toBe('https://c.test/x');
    expect(builder.error?.requestURL).toBe('https://c.test/x');
    expect(observedURLs).toEqual(['https://c.test/x']);
  });

  test.each([
    ['another origin', 'https://u:p@c.test/x', 'https://c.test/x'],
    ['the same origin', 'https://u:p@b.test/y', 'https://b.test/y'],
  ])(
    "whose sanitizing fails even without the jar, is reported without the URL's userinfo, on %s",
    async (_label, rewritten, reported) => {
      // The hop's first sanitizing runs as usual; every later one throws, as a cookie jar
      // would and then as nothing should, so the report falls back to the bare request.
      const original = Reflect.get(
        HTTPClient.prototype,
        '_sanitizeRedirectRequest',
      ) as (...args: unknown[]) => unknown;
      let calls = 0;
      const sanitizeSpy = spyOn(
        HTTPClient.prototype as unknown as Record<
          string,
          (...args: unknown[]) => unknown
        >,
        '_sanitizeRedirectRequest',
      ).mockImplementation(function (this: unknown, ...args: unknown[]) {
        calls++;
        if (calls === 1) {
          return Reflect.apply(original, this, args);
        }
        throw new Error('sanitizing failed');
      });

      try {
        const adapter: HTTPAdapter = {
          getType: () => 'mock',
          send: (): Promise<AdapterResponse> =>
            Promise.resolve({
              status: 302,
              headers: { location: 'https://b.test/x' },
              body: null,
            }),
        };
        const client = new HTTPClient({ adapter, followRedirects: true });
        client.addRequestInterceptor(
          (request) => ({ ...request, requestURL: rewritten }),
          { phases: ['redirect'] },
        );
        const observedURLs: string[] = [];
        client.addErrorObserver((_error, request) => {
          observedURLs.push(request.requestURL);
        });

        const builder = client.get('https://a.test/start');
        const response = await builder.send();

        expect(builder.error?.code).toBe('request_setup_error');
        expect(calls).toBe(3);
        expect(response.requestURL).toBe(reported);
        expect(observedURLs).toEqual([reported]);
      } finally {
        sanitizeSpy.mockRestore();
      }
    },
  );

  test('to the same origin, is reported without the Cookie the jar built for the previous URL', async () => {
    class FailingJar extends CookieJar {
      public override getCookieHeaderString(url: string): string {
        if (url.includes('/public')) {
          throw new Error('jar down');
        }
        return super.getCookieHeaderString(url);
      }
    }

    const jar = new FailingJar();
    jar.parseSetCookieHeader('admin=1; Path=/admin', 'https://a.test/admin');
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: (): Promise<AdapterResponse> =>
        Promise.resolve({
          status: 302,
          headers: { location: '/public' },
          body: null,
        }),
    };
    const client = new HTTPClient({
      adapter,
      followRedirects: true,
      cookieJar: jar,
    });
    const observed: Array<Record<string, unknown>> = [];
    client.addErrorObserver((_error, request) => {
      observed.push(request.headers);
    });

    const builder = client.get('https://a.test/admin/x');
    await builder.send();

    expect(builder.error?.code).toBe('request_setup_error');
    expect(observed).toHaveLength(1);
    expect(observed[0]).not.toHaveProperty('cookie');
  });
});

describe('a cancel or timeout wins over a cookie jar that throws', () => {
  function throwingJar(failure: unknown = new Error('jar refused')): {
    jar: CookieJar;
    restore: () => void;
  } {
    const jar = new CookieJar();
    const spy = spyOn(jar, 'processResponseHeaders').mockImplementation(() => {
      throw failure;
    });
    return { jar, restore: () => spy.mockRestore() };
  }

  // Rejects mid-body, tagged with the headers that arrived, once the attempt aborts.
  function midBodyAbortAdapter(): HTTPAdapter {
    return {
      getType: () => 'fetch',
      send: (request: AdapterRequest): Promise<AdapterResponse> =>
        new Promise((_, reject) => {
          request.signal?.addEventListener('abort', () => {
            reject(
              Object.assign(new Error('aborted'), {
                name: 'AbortError',
                [RESPONSE_STREAM_ABORT_FLAG]: true,
                [STREAM_ABORT_STATUS_KEY]: 200,
                [STREAM_ABORT_HEADERS_KEY]: { 'set-cookie': ['a=b'] },
              }),
            );
          });
        }),
    };
  }

  test('a cancel mid-body is a cancel', async () => {
    const { jar, restore } = throwingJar();
    try {
      const request = new HTTPClient({
        adapter: midBodyAbortAdapter(),
        cookieJar: jar,
      }).get('https://example.com/');
      const pending = request.send();
      setTimeout(() => request.cancel('user gave up'), 5);
      const response = await pending;

      expect(request.error?.code).toBe('canceled');
      expect(request.error?.cancelReason).toBe('user gave up');
      expect(response.isCanceled).toBe(true);
    } finally {
      restore();
    }
  });

  test('a per-attempt timeout mid-body is the stream timeout', async () => {
    const { jar, restore } = throwingJar();
    try {
      const request = new HTTPClient({
        adapter: midBodyAbortAdapter(),
        cookieJar: jar,
        timeout: 10,
      }).get('https://example.com/');
      const response = await request.send();

      expect(request.error?.code).toBe('stream_response_error');
      expect(response.isTimeout).toBe(true);
      expect(response.status).toBe(200);
    } finally {
      restore();
    }
  });

  test('a jar that throws an AbortError on an answer that arrived after the timer fired is that jar failure, not a timeout', async () => {
    // The timer fires before the adapter's late answer is read; the jar then throws an
    // AbortError of its own on it. Only the timer's own reason is the timeout: the answer
    // arrived whole, so this is its adapter_error, not sent again.
    const { jar, restore } = throwingJar(
      new DOMException('read aborted', 'AbortError'),
    );
    let sends = 0;
    const adapter: HTTPAdapter = {
      getType: () => 'mock',
      send: () => {
        sends++;
        return new Promise((resolve) =>
          setTimeout(
            () => resolve({ status: 200, headers: { x: 'y' }, body: null }),
            40,
          ),
        );
      },
    };
    const ends: Array<{ status: number; willRetry: boolean }> = [];
    try {
      const request = new HTTPClient({
        adapter,
        cookieJar: jar,
        timeout: 5,
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 0 },
      })
        .get('https://example.com/')
        .onAttemptEnd((event) => {
          ends.push({ status: event.status, willRetry: event.willRetry });
        });
      const response = await request.send();

      expect(sends).toBe(1);
      expect(request.error?.code).toBe('adapter_error');
      expect(request.error?.message).toBe(
        'Cookie jar failed to process response headers',
      );
      expect(response.isTimeout).toBe(false);
      expect(response.status).toBe(200);
      expect(ends).toEqual([{ status: 200, willRetry: false }]);
    } finally {
      restore();
    }
  });
});

test('a caller signal whose removeEventListener throws neither rejects a finished request nor keeps the other listeners', async () => {
  const anyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  const originalAdd = Object.getOwnPropertyDescriptor(
    EventTarget.prototype,
    'addEventListener',
  )?.value as EventTarget['addEventListener'];
  const originalRemove = Object.getOwnPropertyDescriptor(
    EventTarget.prototype,
    'removeEventListener',
  )?.value as EventTarget['removeEventListener'];
  const counts = new Map<AbortSignal, number>();
  const add = spyOn(
    EventTarget.prototype,
    'addEventListener',
  ).mockImplementation(function (
    this: EventTarget,
    ...args: Parameters<typeof originalAdd>
  ) {
    if (this instanceof AbortSignal && args[0] === 'abort') {
      counts.set(this, (counts.get(this) ?? 0) + 1);
    }
    Reflect.apply(originalAdd, this, args);
  });
  const remove = spyOn(
    EventTarget.prototype,
    'removeEventListener',
  ).mockImplementation(function (
    this: EventTarget,
    ...args: Parameters<typeof originalRemove>
  ) {
    if (this instanceof AbortSignal && args[0] === 'abort') {
      counts.set(this, (counts.get(this) ?? 0) - 1);
    }
    Reflect.apply(originalRemove, this, args);
  });
  Object.defineProperty(AbortSignal, 'any', {
    value: undefined,
    configurable: true,
  });
  const callerSignal = new AbortController().signal;
  Object.defineProperty(callerSignal, 'removeEventListener', {
    value: () => {
      throw new Error('remove refused');
    },
  });
  const adapter: HTTPAdapter = {
    getType: () => 'mock',
    send: () => Promise.resolve({ status: 200, headers: {}, body: null }),
  };
  try {
    const response = await new HTTPClient({ adapter })
      .get('https://example.com/')
      .signal(callerSignal)
      .send();

    expect(response.status).toBe(200);
    expect(counts.get(callerSignal)).toBe(1);
    counts.delete(callerSignal);
    expect(counts.size).toBeGreaterThanOrEqual(2);
    expect([...counts.values()].every((count) => count === 0)).toBe(true);
  } finally {
    add.mockRestore();
    remove.mockRestore();
    if (anyDescriptor) {
      Object.defineProperty(AbortSignal, 'any', anyDescriptor);
    } else {
      Reflect.deleteProperty(AbortSignal, 'any');
    }
  }
});

describe('observers and a request that ends without them', () => {
  const answering = (type: string, answers: Record<string, unknown>[]) => {
    let index = 0;
    return {
      getType: () => type,
      send: () =>
        Promise.resolve(answers[Math.min(index++, answers.length - 1)]),
    } as unknown as HTTPAdapter;
  };
  const settledWithin = <T>(promise: Promise<T>) =>
    Promise.race([
      promise,
      new Promise<'still pending'>((resolve) => {
        setTimeout(() => resolve('still pending'), 1000);
      }),
    ]);

  test.each([
    {
      phase: 'redirect',
      answers: [
        { status: 302, headers: { location: '/next' }, body: null },
        { status: 200, headers: {}, body: null },
      ],
    },
    {
      phase: 'retry',
      answers: [
        { status: 503, headers: {}, body: null },
        { status: 200, headers: {}, body: null },
      ],
    },
  ] as const)(
    'a cancel does not wait on a $phase observer that never settles',
    async ({ phase, answers }) => {
      const client = new HTTPClient({
        adapter: answering('node', [...answers]),
        baseURL: 'http://a.test',
        followRedirects: true,
        retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      });
      let isObserved: () => void = () => {};
      const observed = new Promise<void>((resolve) => {
        isObserved = resolve;
      });
      client.addResponseObserver(
        () => {
          isObserved();
          return new Promise<void>(() => {});
        },
        { phases: [phase] },
      );

      const builder = client.get('/');
      const sent = builder.send();
      await observed;
      builder.cancel('stop');

      const response = await settledWithin(sent);

      expect(response).not.toBe('still pending');
      expect((response as { isCanceled: boolean }).isCanceled).toBe(true);
      expect(builder.state).toBe('canceled');
      expect(client.listRequests().count).toBe(0);
    },
  );

  test('a cancel does not wait on a retry error observer that never settles', async () => {
    let attempts = 0;
    const client = new HTTPClient({
      adapter: {
        getType: () => 'node',
        send: () => {
          attempts++;
          return Promise.reject(new Error('down'));
        },
      } as unknown as HTTPAdapter,
      baseURL: 'http://a.test',
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
    });
    let isObserved: () => void = () => {};
    const observed = new Promise<void>((resolve) => {
      isObserved = resolve;
    });
    client.addErrorObserver(
      () => {
        isObserved();
        return new Promise<void>(() => {});
      },
      { phases: ['retry'] },
    );

    const builder = client.get('/');
    const sent = builder.send();
    await observed;
    builder.cancel('stop');

    const response = await settledWithin(sent);

    expect((response as { isCanceled: boolean }).isCanceled).toBe(true);
    expect(attempts).toBe(1);
  });

  test('a cancel while an observer runs leaves the later ones of that phase unrun', async () => {
    const client = new HTTPClient({
      adapter: answering('node', [
        { status: 503, headers: {}, body: null },
        { status: 200, headers: {}, body: null },
      ]),
      baseURL: 'http://a.test',
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
    });
    let calls: string[] = [];
    let release: () => void = () => {};
    const builder = client.get('/');
    client.addResponseObserver(
      () => {
        calls.push('first');
        builder.cancel('stop');
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { phases: ['retry'] },
    );
    client.addResponseObserver(
      () => {
        calls.push('second');
      },
      { phases: ['retry'] },
    );
    client.addErrorObserver(
      () => {
        calls.push('final');
      },
      { phases: ['final'] },
    );

    const response = await settledWithin(builder.send());
    const seenAtAnswer = calls;
    calls = [...calls];
    release();
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });

    expect((response as { isCanceled: boolean }).isCanceled).toBe(true);
    expect(seenAtAnswer).toEqual(['first', 'final']);
    expect(calls).toEqual(['first', 'final']);
  });

  test('a bodiless hop that fails reporting the body went out keeps the earlier upload failure', async () => {
    let attempts = 0;
    const client = new HTTPClient({
      adapter: {
        getType: () => 'node',
        send: () => {
          attempts++;
          if (attempts === 1) {
            return Promise.resolve({
              status: 302,
              headers: { location: '/next' },
              body: null,
              requestBodySettled: Promise.resolve(new Error('cut')),
            });
          }
          const failure = new Error('down');
          Object.defineProperty(failure, REQUEST_BODY_SETTLED_KEY, {
            value: Promise.resolve(undefined),
          });
          return Promise.reject(failure);
        },
      } as unknown as HTTPAdapter,
      baseURL: 'http://a.test',
      followRedirects: true,
    });

    const response = await client.post('/x', { body: 'hi' }).send();

    expect((await response.requestBodySettled)?.message).toBe('cut');
  });

  test('a bodiless hop that reports the body went out keeps the earlier upload failure', async () => {
    const client = new HTTPClient({
      adapter: answering('node', [
        {
          status: 302,
          headers: { location: '/next' },
          body: null,
          requestBodySettled: Promise.resolve(new Error('cut')),
        },
        {
          status: 200,
          headers: {},
          body: null,
          requestBodySettled: Promise.resolve(undefined),
        },
      ]),
      baseURL: 'http://a.test',
      followRedirects: true,
    });

    const response = await client.post('/x', { body: 'hi' }).send();

    expect((await response.requestBodySettled)?.message).toBe('cut');
  });

  test.each([[null], ['nope']])(
    'an unusable requestBodySettled (%p) on a later hop keeps the earlier upload failure',
    async (unusable) => {
      const client = new HTTPClient({
        adapter: answering('node', [
          {
            status: 302,
            headers: { location: '/next' },
            body: null,
            requestBodySettled: Promise.resolve(new Error('cut')),
          },
          {
            status: 200,
            headers: {},
            body: null,
            requestBodySettled: unusable,
          },
        ]),
        baseURL: 'http://a.test',
        followRedirects: true,
      });

      const response = await client.post('/x', { body: 'hi' }).send();

      expect((await response.requestBodySettled)?.message).toBe('cut');
    },
  );

  test('userAgent is sent with an xhr adapter outside a browser', async () => {
    const original = (globalThis as { XMLHttpRequest?: unknown })
      .XMLHttpRequest;
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = class {};
    try {
      let sentHeaders: Record<string, unknown> = {};
      const client = new HTTPClient({
        adapter: {
          getType: () => 'xhr',
          send: (request: { headers: Record<string, unknown> }) => {
            sentHeaders = request.headers;
            return Promise.resolve({ status: 200, headers: {}, body: null });
          },
        } as unknown as HTTPAdapter,
        baseURL: 'http://a.test',
        userAgent: 'mine/1',
      });

      await client.get('/').send();

      expect(sentHeaders['user-agent']).toBe('mine/1');
    } finally {
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = original;
    }
  });
});

describe('user-agent header', () => {
  const sentUserAgent = async (
    config: Partial<HTTPClientConfig>,
    headers?: Record<string, string | null>,
  ) => {
    let sent: Record<string, unknown> = {};
    const client = new HTTPClient({
      adapter: {
        getType: () => 'node',
        send: (request: { headers: Record<string, unknown> }) => {
          sent = request.headers;
          return Promise.resolve({ status: 200, headers: {}, body: null });
        },
      } as unknown as HTTPAdapter,
      baseURL: 'http://a.test',
      ...config,
    });

    await client
      .get('/')
      .headers(headers ?? {})
      .send();

    return sent['user-agent'];
  };

  test('the default, then defaultHeaders, then userAgent, then a request, each win over the last', async () => {
    expect(await sentUserAgent({})).toBe(DEFAULT_USER_AGENT);
    expect(
      await sentUserAgent({ defaultHeaders: { 'User-Agent': 'default/1' } }),
    ).toBe('default/1');
    expect(
      await sentUserAgent({
        userAgent: 'config/1',
        defaultHeaders: { 'User-Agent': 'default/1' },
      }),
    ).toBe('config/1');
    expect(
      await sentUserAgent(
        {
          userAgent: 'config/1',
          defaultHeaders: { 'User-Agent': 'default/1' },
        },
        { 'USER-AGENT': 'request/1' },
      ),
    ).toBe('request/1');
  });

  test('a null one on a request sends none', async () => {
    expect(
      await sentUserAgent({ userAgent: 'config/1' }, { 'user-agent': null }),
    ).toBeUndefined();
  });
});

/** What a client with a custom adapter sends `form` as: the adapter's and an observer's. */
async function formsHandedOver(form: FormData): Promise<{
  adapterText: string;
  observedText: string;
  adapterForm: FormData;
  observedForm: FormData;
}> {
  let handed: unknown;
  const adapter: HTTPAdapter = {
    getType: () => 'fetch',
    send: (request: AdapterRequest): Promise<AdapterResponse> => {
      handed = request.body;
      return Promise.resolve({ status: 204, headers: {}, body: null });
    },
  };
  const client = new HTTPClient({ adapter, baseURL: 'http://example.test' });
  let observed: unknown;
  client.addResponseObserver((_response, request) => {
    observed = request.rawBody;
  });

  const response = await client.post('/upload').formData(form).send();
  expect(response.status).toBe(204);

  return {
    adapterText: await new Response(handed as FormData).text(),
    observedText: await new Response(observed as FormData).text(),
    adapterForm: handed as FormData,
    observedForm: observed as FormData,
  };
}

test('a custom adapter and the observers are handed a form with each file under the last segment of its name', async () => {
  const form = new FormData();
  form.append('nested', new File(['y'], 'reports/2024/q1.csv'));
  form.append('windows', new File(['w'], 'C:\\Users\\me\\w.txt'));
  form.append('plain', new File(['p'], 'kept.txt'));
  form.append('field', 'value');

  const { adapterText, observedText, adapterForm, observedForm } =
    await formsHandedOver(form);
  // A file in the form reports the name it is sent by too, on every runtime.
  for (const handed of [adapterForm, observedForm]) {
    expect((handed.get('nested') as File).name).toBe('q1.csv');
    expect((handed.get('windows') as File).name).toBe('w.txt');
    expect(await (handed.get('nested') as File).text()).toBe('y');
  }
  for (const text of [adapterText, observedText]) {
    expect(text).toContain('name="nested"; filename="q1.csv"');
    expect(text).toContain('name="windows"; filename="w.txt"');
    expect(text).toContain('name="plain"; filename="kept.txt"');
    expect(text).not.toContain('reports/');
    expect(text).toContain('value');
  }

  // The caller's form is left as it was.
  expect((form.get('nested') as File).name).toBe('reports/2024/q1.csv');
});

describe('a file backed by a path on Bun', () => {
  test('a custom adapter is handed it under the last segment of its path', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-part-name-'));
    const path = join(directory, 'report.txt');
    writeFileSync(path, 'hello');
    try {
      const form = new FormData();
      form.append('upload', Bun.file(path));

      const { adapterText, observedText, adapterForm, observedForm } =
        await formsHandedOver(form);
      for (const text of [adapterText, observedText]) {
        expect(text).toContain('filename="report.txt"');
        expect(text).not.toContain(directory);
      }
      for (const handed of [adapterForm, observedForm]) {
        const file = handed.get('upload') as File;
        expect(file.name).toBe('report.txt');
        expect(await file.text()).toBe('hello');
      }
      expect((form.get('upload') as File).name).toBe(path);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

test('on Bun, a custom adapter is handed a part with no name as blob, as NodeAdapter sends it', async () => {
  const form = new FormData();
  form.append('fromBlob', new Blob(['a']));
  form.append('emptyName', new File(['c'], ''));
  form.append('named', new File(['b'], 'kept.txt'));

  const namesOf = (from: FormData) =>
    [from.get('fromBlob'), from.get('emptyName')].map(
      (value) => (value as File).name,
    );
  const before = namesOf(form);
  const { adapterText, adapterForm, observedForm } =
    await formsHandedOver(form);
  expect(adapterText).toContain('name="fromBlob"; filename="blob"');
  expect(adapterText).toContain('name="emptyName"; filename="blob"');
  expect(adapterText).toContain('name="named"; filename="kept.txt"');
  // Sending it leaves the caller's form as it was.
  expect(namesOf(form)).toEqual(before);

  // A part with no name reports `blob` in the form handed over.
  for (const handed of [adapterForm, observedForm]) {
    expect(namesOf(handed)).toEqual(['blob', 'blob']);
  }
});

test('on Bun, a filename a file was appended under, which its entry does not report, is not sent either', async () => {
  const form = new FormData();
  form.append('upload', new File(['x'], 'q1.csv'), 'reports/2024/q1.csv');

  const sent = await new Response(formAsSent(form)).text();
  expect(sent).toContain('filename="q1.csv"');
  expect(sent).not.toContain('reports/');

  const { adapterText, observedText } = await formsHandedOver(form);
  for (const text of [adapterText, observedText]) {
    expect(text).toContain('filename="q1.csv"');
    expect(text).not.toContain('reports/');
  }
});

describe('a caller signal this runtime did not make', () => {
  const polyfillSignal = () => {
    const target = new EventTarget() as EventTarget & {
      aborted: boolean;
      reason: unknown;
    };
    target.aborted = false;
    target.reason = undefined;
    Object.defineProperty(target, Symbol.toStringTag, {
      value: 'AbortSignal',
    });
    return {
      signal: target as unknown as AbortSignal,
      abort: (reason: unknown) => {
        target.aborted = true;
        target.reason = reason;
        target.dispatchEvent(new Event('abort'));
      },
    };
  };

  test('runs the request, and its abort cancels it', async () => {
    let sentSignal: AbortSignal | undefined;
    const client = new HTTPClient({
      adapter: {
        getType: () => 'node',
        send: (request: { signal?: AbortSignal }) => {
          sentSignal = request.signal;
          return new Promise((_resolve, reject) => {
            request.signal?.addEventListener('abort', () => {
              reject(request.signal?.reason as Error);
            });
          });
        },
      } as unknown as HTTPAdapter,
      baseURL: 'http://a.test',
    });
    const { signal, abort } = polyfillSignal();

    const sent = client.get('/').signal(signal).send();
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });

    expect(sentSignal).toBeInstanceOf(AbortSignal);

    abort('stop');
    const response = await sent;

    expect(response.isCanceled).toBe(true);
  });

  test('already aborted, it cancels without an attempt', async () => {
    let attempts = 0;
    const client = new HTTPClient({
      adapter: {
        getType: () => 'node',
        send: () => {
          attempts++;
          return Promise.resolve({ status: 200, headers: {}, body: null });
        },
      } as unknown as HTTPAdapter,
      baseURL: 'http://a.test',
    });
    const { signal, abort } = polyfillSignal();
    abort('stop');

    const response = await client.get('/').signal(signal).send();

    expect(response.isCanceled).toBe(true);
    expect(attempts).toBe(0);
  });
});

describe('HTTPClient — redirect hop header copies', () => {
  test.each([
    ['a same-origin', 'https://a.test/next', 'x-tag'],
    ['a cross-origin', 'https://b.test/next', 'if-none-match'],
  ])(
    '%s hop shares no header array with the request that just ran',
    (_label, nextURL, name) => {
      const sanitize = Reflect.get(
        HTTPClient.prototype,
        '_sanitizeRedirectRequest',
      ) as (...args: unknown[]) => { headers: Record<string, unknown> };
      const values = ['"a"', '"b"'];
      const client = new HTTPClient({ adapter: new MockAdapter() });

      const next = Reflect.apply(sanitize, client, [
        {
          requestURL: nextURL,
          method: 'GET',
          headers: { [name]: values },
          body: undefined,
        },
        {
          fromURL: 'https://a.test/start',
          before: { method: 'GET', body: undefined },
        },
      ]);

      expect(next.headers[name]).toEqual(values);
      expect(next.headers[name]).not.toBe(values);
    },
  );
});

/** A sink that takes every write and does nothing else. */
function makeQuietSink(): WritableLike {
  return {
    write: (_chunk, callback) => {
      callback?.(null);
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
}

test("dot segments in a path resolve past baseURL's path, which is a prefix, not a boundary", async () => {
  const adapter = new MockAdapter();
  adapter.routes.get('/admin', () => ({ status: 200 }));
  adapter.routes.get('/tenant-a/users/..%2F..%2Fadmin', () => ({
    status: 200,
  }));
  const client = new HTTPClient({
    adapter,
    baseURL: 'https://api.test/tenant-a',
  });

  for (const path of ['/users/../../admin', '/users/%2e%2e/%2e%2e/admin']) {
    const response = await client.get(path).send();
    expect(response.requestURL).toBe('https://api.test/admin');
  }

  // Encoded with `encodeURIComponent`, the value stays one segment.
  const encoded = await client
    .get(`/users/${encodeURIComponent('../../admin')}`)
    .send();
  expect(encoded.requestURL).toBe(
    'https://api.test/tenant-a/users/..%2F..%2Fadmin',
  );
});

describe('HTTPClient - request headers observers see', () => {
  test.each(['fetch', 'xhr'] as const)(
    "a custom '%s' adapter is handed, and observers shown, the one Cookie sent and the caller's Content-Length",
    async (type) => {
      // Restored after each test.
      (globalThis as Record<string, unknown>).XMLHttpRequest = class {};
      const handed: Array<Record<string, string | string[]>> = [];
      const adapter: HTTPAdapter = {
        getType: () => type,
        send: (request: AdapterRequest): Promise<AdapterResponse> => {
          handed.push(request.headers);
          return Promise.resolve({ status: 204, headers: {}, body: null });
        },
      };
      const client = new HTTPClient({
        adapter,
        baseURL: 'http://example.test',
      });
      const observed: Array<Record<string, string | string[]>> = [];
      client.addResponseObserver((_response, request) => {
        observed.push(request.headers);
      });

      await client
        .post('/x')
        .headers({ cookie: ['', 'a=1', ' ', 'b=2'], 'content-length': '999' })
        .text('abc')
        .send();

      for (const headers of [handed[0], observed[0]]) {
        expect(headers.cookie).toBe('a=1; b=2');
        expect(headers['content-length']).toBe('999');
      }
    },
  );
});

test('a sink with async write and end methods is a WritableLike', () => {
  // A compile-time check: without the promise in `write`'s return type, this fails tsc.
  const sink = {
    async write(_chunk: Uint8Array | string): Promise<void> {},
    async end(): Promise<void> {},
    on() {
      return this;
    },
    once() {
      return this;
    },
    destroy() {},
  } satisfies WritableLike;

  expect(typeof sink.write).toBe('function');
});

test("a subclass cannot swap the client's adapter after construction, where it would dispatch under the first adapter's type", () => {
  class Swapping extends HTTPClient {
    public swap(adapter: HTTPAdapter): void {
      (this as unknown as { _adapter: HTTPAdapter })._adapter = adapter;
    }
  }
  const client = new Swapping({ adapter: new MockAdapter() });
  const node: HTTPAdapter = {
    getType: () => 'node',
    send: () => Promise.resolve({ status: 200, headers: {}, body: null }),
  };

  expect(() => {
    client.swap(node);
  }).toThrow(TypeError);
  // Nor redefined in its place.
  expect(() =>
    Object.defineProperty(client, '_adapter', { value: node }),
  ).toThrow(TypeError);
  expect(client.adapterType).toBe('mock');
});

test.each([
  'https://api.test\u0000',
  'https://api.test/api\u0001',
  'https://api.test\u001F',
])(
  'a baseURL ending in a control character the URL parser trims is refused, as one ending in whitespace is: %j',
  (baseURL) => {
    expect(() => new HTTPClient({ baseURL })).toThrow(
      'HTTPClient baseURL must be an absolute http(s) URL',
    );
  },
);

test('an empty retryPolicy is refused, not given the strategy polluted onto Object.prototype', () => {
  Object.defineProperty(Object.prototype, 'strategy', {
    value: 'fixed',
    writable: true,
    configurable: true,
  });
  try {
    expect(() => new HTTPClient({ retryPolicy: {} as never })).toThrow(
      'Invalid strategy provided.',
    );
  } finally {
    delete (Object.prototype as Record<string, unknown>).strategy;
  }
});

test.each([
  [
    'own',
    Object.defineProperty({}, 'constructor', {
      value: ['GET'],
      enumerable: true,
    }),
  ],
  ['inherited', Object.create({ constructor: ['GET'] }) as object],
])(
  'a callback filter with an %s constructor data field is refused as any field it does not take',
  (_label, filter) => {
    const client = new HTTPClient({});

    expect(() => client.addResponseObserver(() => {}, filter as never)).toThrow(
      'HTTPClient response observer filter has no "constructor" field',
    );
  },
);

test('a class filter whose constructor shadows a base prototype constructor data field is not refused', () => {
  class Base {}
  Object.defineProperty(Base.prototype, 'constructor', { value: null });
  class Filter extends Base {
    public methods = ['GET'];
  }
  const client = new HTTPClient({});

  expect(() =>
    client.addResponseObserver(() => {}, new Filter() as never),
  ).not.toThrow();
});

test('a callback filter that is a class instance is not refused for its inherited constructor', () => {
  class Filter {
    public methods = ['GET'];
  }
  const client = new HTTPClient({});

  expect(() =>
    client.addResponseObserver(() => {}, new Filter() as never),
  ).not.toThrow();
});

test('a numeric response header value type-checks, from a custom adapter and a mock route, and is read as its text', async () => {
  const answer: HTTPAdapterResponse = {
    status: 200,
    headers: { 'content-length': 2, 'x-list': [1, 'b'] },
    body: 'ok',
  };
  const custom = new HTTPClient({
    adapter: { getType: () => 'mock', send: () => Promise.resolve(answer) },
  });
  const adapter = new MockAdapter();
  adapter.routes.get('/x', () => ({
    status: 200,
    headers: { 'content-length': 2 },
    body: 'ok',
  }));
  const mocked = new HTTPClient({ adapter, baseURL: 'http://api.test' });

  const fromCustom = await custom.get('http://api.test/x').send();
  const fromMock = await mocked.get('/x').send();

  expect(fromCustom.headers['content-length']).toBe('2');
  expect(fromCustom.headers['x-list']).toBe('1, b');
  expect(fromMock.headers['content-length']).toBe('2');
});

test("an adapter's headers, a number among them, type-check as CookieJar response headers", () => {
  const jar = new CookieJar();
  const answer: HTTPAdapterResponse = {
    status: 200,
    headers: { 'content-length': 2, 'set-cookie': 'a=1' },
  };

  jar.processResponseHeaders(answer.headers, 'http://api.test/');

  expect(jar.getCookieHeaderString('http://api.test/')).toBe('a=1');
});

test('repeated Cookie values an adapter answers with are joined by a semicolon, as Node joins them', async () => {
  const answer: HTTPAdapterResponse = {
    status: 200,
    headers: { cookie: ['a=1', 'b=2'], Cookie: 'c=3' },
    body: 'ok',
  };
  const client = new HTTPClient({
    adapter: { getType: () => 'mock', send: () => Promise.resolve(answer) },
  });

  const response = await client.get('http://api.test/x').send();

  expect(response.headers.cookie).toBe('a=1; b=2; c=3');
});

test('a numeric set-cookie line does not type-check, from a custom adapter or a mock route', () => {
  const custom: HTTPAdapterResponse = {
    status: 200,
    // @ts-expect-error A set-cookie line is a string.
    headers: { 'set-cookie': 42 },
  };
  const mocked: MockResponse = {
    status: 200,
    // @ts-expect-error A set-cookie line is a string.
    headers: { 'set-cookie': [1] },
  };
  const capitalized: HTTPAdapterResponse = {
    status: 200,
    // @ts-expect-error A set-cookie line is a string, however the name is spelled.
    headers: { 'Set-Cookie': 42 },
  };
  const uppercase: MockResponse = {
    status: 200,
    // @ts-expect-error A set-cookie line is a string, however the name is spelled.
    headers: { 'SET-COOKIE': [1] },
  };
  const lines: MockResponse = {
    status: 200,
    headers: { 'Set-Cookie': ['a=1', 'b=2'], 'content-length': 2 },
  };

  expect([custom, mocked, capitalized, uppercase, lines]).toHaveLength(5);
});
