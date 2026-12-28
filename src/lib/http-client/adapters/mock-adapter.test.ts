import * as arrayCopy from '../../internal/array-copy';
import { countedSparseHeaderValue } from '../internal/sparse-header-test-utils';
import { raceSentinel } from '../../internal/race-sentinel-test-utils';
import { describe, expect, test, beforeEach, spyOn } from 'bun:test';
import * as binaryView from '../../internal/binary-view';
import vm from 'node:vm';
import { MockAdapter } from './mock-adapter';
import {
  NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG,
  RESPONSE_STREAM_ABORT_FLAG,
} from '../consts';
import type { MockAdapterConfig, MockFormData } from './mock-adapter';
import {
  scriptFormEntries,
  useScriptedFormEntries,
} from '../test-helpers/scripted-form-entries';
import { HTTPClient } from '../http-client';
import { CookieJar } from '../cookie-jar';
import type {
  AdapterRequest,
  AdapterResponse,
  AdapterType,
  HTTPAdapter,
} from '../types';
import type { Cookie } from '../cookie-jar';
import { hostileRejections } from '../../internal/hostile-promise-test-utils';

function makeCookie(
  overrides: Partial<Cookie> & { name: string; value: string },
): Cookie {
  return {
    domain: 'mock.test',
    path: '/',
    createdAt: Date.now(),
    ...overrides,
  };
}

useScriptedFormEntries();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClient(
  adapter: MockAdapter,
  baseURL = 'http://mock.test',
  extra: Record<string, unknown> = {},
) {
  return new HTTPClient({ adapter, baseURL, ...extra });
}

// Minimal AdapterRequest for low-level adapter tests
function makeAdapterRequest(
  overrides: Partial<AdapterRequest> = {},
): AdapterRequest {
  return {
    requestURL: '/test',
    method: 'GET',
    headers: {},
    body: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// HTTPClient-level tests (primary — reflects real usage)
// ---------------------------------------------------------------------------

describe('MockAdapter via HTTPClient', () => {
  let adapter: MockAdapter;
  let client: HTTPClient;

  beforeEach(() => {
    adapter = new MockAdapter();
    client = makeClient(adapter);
  });

  // --- HTTP methods ---

  test('GET route returns JSON response', async () => {
    adapter.routes.get('/users', () => ({ status: 200, body: [{ id: 1 }] }));

    const res = await client.get('/users').send<{ id: number }[]>();
    expect(res.status).toBe(200);
    expect(res.isJSON).toBe(true);
    expect(res.body).toEqual([{ id: 1 }]);
  });

  test('POST route receives parsed JSON body', async () => {
    let captured: unknown;

    adapter.routes.post('/users', (req) => {
      captured = req.body;
      return { status: 201, body: { created: true } };
    });

    await client.post('/users').json({ name: 'Alice' }).send();
    expect(captured).toEqual({ name: 'Alice' });
  });

  test('POST route keeps invalid JSON request body as a string', async () => {
    let captured: unknown;

    adapter.routes.post('/users', (req) => {
      captured = req.body;
      return { status: 200 };
    });

    await client
      .post('/users')
      .headers({ 'content-type': 'application/json' })
      .body('{"name":')
      .send();

    expect(captured).toBe('{"name":');
  });

  test('POST route receives binary body as raw bytes', async () => {
    let captured: unknown;
    const bytes = new Uint8Array([0, 255, 10, 13]);

    adapter.routes.post('/upload-bytes', (req) => {
      captured = req.body;
      return { status: 204 };
    });

    await client.post('/upload-bytes').body(bytes).send();

    expect(captured).toBeInstanceOf(Uint8Array);
    expect(Array.from(captured as Uint8Array)).toEqual(Array.from(bytes));
  });

  test('PUT route receives path param and body', async () => {
    adapter.routes.put('/users/:id', (req) => ({
      status: 200,
      body: { id: req.params.id, updated: true },
    }));

    const res = await client
      .put('/users/42')
      .json({ name: 'Bob' })
      .send<{ id: string; updated: boolean }>();

    expect(res.status).toBe(200);
    expect(res.body.id).toBe('42');
  });

  test('PATCH route', async () => {
    adapter.routes.patch('/items/:id', () => ({
      status: 200,
      body: { patched: true },
    }));

    const res = await client.patch('/items/7').send<{ patched: boolean }>();
    expect(res.body.patched).toBe(true);
  });

  test('DELETE route', async () => {
    adapter.routes.delete('/items/:id', (req) => ({
      status: 200,
      body: { deleted: true, id: req.params.id },
    }));

    const res = await client
      .delete('/items/5')
      .send<{ deleted: boolean; id: string }>();

    expect(res.body.deleted).toBe(true);
    expect(res.body.id).toBe('5');
  });

  test('HEAD route returns headers, no body', async () => {
    adapter.routes.head('/ping', () => ({
      status: 200,
      headers: { 'x-pong': 'true' },
    }));

    const res = await client.head('/ping').send();
    expect(res.status).toBe(200);
    expect(res.headers['x-pong']).toBe('true');
  });

  test('HEAD responses ignore any handler body', async () => {
    adapter.routes.head('/ping-body', () => ({
      status: 200,
      body: { unexpected: true },
      headers: { 'content-type': 'application/json' },
    }));

    const res = await client.head('/ping-body').send();
    expect(res.body).toBeNull();
  });

  // --- path params & query ---

  test('exposes multiple path params', async () => {
    let captured: Record<string, string> = {};

    adapter.routes.get('/orgs/:org/repos/:repo', (req) => {
      captured = req.params;
      return { status: 200 };
    });

    await client.get('/orgs/acme/repos/widget').send();
    expect(captured).toEqual({ org: 'acme', repo: 'widget' });
  });

  test('exposes query params', async () => {
    let captured: unknown;

    adapter.routes.get('/search', (req) => {
      captured = req.query;
      return { status: 200 };
    });

    await client.get('/search').params({ q: 'hello', page: '2' }).send();
    expect(captured).toMatchObject({ q: 'hello', page: '2' });
  });

  test('parses nested query params via qs', async () => {
    let captured: unknown;

    adapter.routes.get('/filter', (req) => {
      captured = req.query;
      return { status: 200 };
    });

    // qs bracket notation — client encodes params, adapter parses them back
    await client
      .get('/filter')
      .params({ where: { active: 'true', role: 'admin' } })
      .send();

    expect(captured).toMatchObject({
      where: { active: 'true', role: 'admin' },
    });
  });

  // --- 404 / 500 ---

  test('unregistered route returns 404', async () => {
    const res = await client.get('/unknown').send();
    expect(res.status).toBe(404);
  });

  test('handler throw returns 500', async () => {
    adapter.routes.get('/boom', () => {
      throw new Error('oops');
    });

    const res = await client.get('/boom').send();
    expect(res.status).toBe(500);
  });

  test('onHandlerError handler overrides default 500', async () => {
    const errorAdapter = new MockAdapter({
      onHandlerError: (_req, error) => ({
        status: 422,
        body: { message: (error as Error).message },
      }),
    });

    const errorClient = makeClient(errorAdapter);
    errorAdapter.routes.get('/boom', () => {
      throw new Error('validation failed');
    });

    const res = await errorClient.get('/boom').send<{ message: string }>();
    expect(res.status).toBe(422);
    expect(res.body.message).toBe('validation failed');
  });

  test('onHandlerError handler falling back to 500 when it also throws', async () => {
    const errorAdapter = new MockAdapter({
      onHandlerError: () => {
        throw new Error('error handler exploded');
      },
    });

    const errorClient = makeClient(errorAdapter);
    errorAdapter.routes.get('/boom', () => {
      throw new Error('original');
    });

    const res = await errorClient.get('/boom').send();
    expect(res.status).toBe(500);
  });

  // --- response body & content-type ---

  test('object body is parsed as JSON by the client', async () => {
    adapter.routes.get('/data', () => ({ status: 200, body: { value: 42 } }));
    const res = await client.get('/data').send<{ value: number }>();

    expect(res.isJSON).toBe(true);
    expect(res.body.value).toBe(42);
  });

  test('string body with contentType text is parsed as text by the client', async () => {
    adapter.routes.get('/msg', () => ({
      status: 200,
      body: 'hello',
      contentType: 'text',
    }));

    const res = await client.get('/msg').send<string>();
    expect(res.isText).toBe(true);
    expect(res.body).toBe('hello');
  });

  test('malformed JSON is surfaced as text with isParseError', async () => {
    adapter.routes.get('/bad-json', () => ({
      status: 200,
      body: '{"broken":',
      contentType: 'json',
    }));

    const res = await client.get('/bad-json').send<string>();
    expect(res.status).toBe(200);
    expect(res.isJSON).toBe(false);
    expect(res.isText).toBe(false);
    expect(res.isParseError).toBe(true);
    expect(res.body).toBe('{"broken":');
  });

  test('an unset content-type header leaves the content type to contentType or the body', async () => {
    for (const [index, value] of [undefined, null, [], [undefined]].entries()) {
      adapter.routes.get(`/unset/${String(index)}`, () => ({
        status: 200,
        body: { a: 1 },
        headers: { 'Content-Type': value as never, 'x-y': '1' },
      }));

      const res = await client
        .get(`/unset/${String(index)}`)
        .send<{ a: number }>();
      expect(res.headers['content-type']).toBe('application/json');
      expect(res.isJSON).toBe(true);
      expect(res.body).toEqual({ a: 1 });
    }

    adapter.routes.get('/unset-text', () => ({
      status: 200,
      body: 'hi',
      contentType: 'text',
      headers: { 'content-type': undefined as never },
    }));
    const text = await client.get('/unset-text').send<string>();
    expect(text.headers['content-type']).toBe('text/plain');
    expect(text.body).toBe('hi');
  });

  test('headers and cookies are fixed when the route answers, as its body is, not after the delay', async () => {
    const headers: Record<string, string> = { 'x-state': 'at-answer' };
    const cookies: Record<string, string> = { session: 'at-answer' };
    adapter.routes.get('/delayed', () => ({
      status: 200,
      body: 'hi',
      headers,
      cookies,
      delay: 30,
    }));

    const sending = client.get('/delayed').send<string>();
    await new Promise((resolve) => setTimeout(resolve, 5));
    headers['x-state'] = 'changed-during-delay';
    cookies.session = 'changed-during-delay';
    const res = await sending;

    expect(res.headers['x-state']).toBe('at-answer');
    expect(res.headers['set-cookie']).toEqual(['session=at-answer; Path=/']);
  });

  test('custom response headers are passed through', async () => {
    adapter.routes.get('/hdr', () => ({
      status: 200,
      headers: { 'x-custom': 'yes' },
    }));

    const res = await client.get('/hdr').send();
    expect(res.headers['x-custom']).toBe('yes');
  });

  test('204 responses ignore any handler body', async () => {
    adapter.routes.get('/empty', () => ({
      status: 204,
      body: { unexpected: true },
      headers: { 'content-type': 'application/json' },
    }));

    const res = await client.get('/empty').send();
    expect(res.body).toBeNull();
  });

  test('304 responses ignore any handler body', async () => {
    adapter.routes.get('/cached', () => ({
      status: 304,
      body: { unexpected: true },
      headers: { 'content-type': 'application/json' },
    }));

    const res = await client.get('/cached').send();
    expect(res.body).toBeNull();
  });

  // --- FormData ---

  test('FormData body is parsed into fields and files', async () => {
    let captured: MockFormData | undefined;

    adapter.routes.post('/upload', (req) => {
      captured = req.body as MockFormData | undefined;
      return { status: 200 };
    });

    const fd = new FormData();
    fd.append('username', 'alice');
    fd.append('avatar', new File(['img'], 'avatar.png', { type: 'image/png' }));
    await client.post('/upload').formData(fd).send();
    expect(captured?.fields).toEqual({ username: 'alice' });
    expect(captured?.files.avatar.name).toBe('avatar.png');
  });

  test('FormData and cookie names of __proto__ stay own keys', async () => {
    let captured: MockFormData | undefined;
    let capturedCookies: Record<string, string> = {};

    adapter.routes.post('/upload', (req) => {
      captured = req.body as MockFormData | undefined;
      capturedCookies = req.cookies;
      return { status: 200 };
    });

    const fd = new FormData();
    fd.append('__proto__', 'field');
    fd.append('__proto__', new File(['img'], 'avatar.png'));
    await client
      .post('/upload')
      .headers({ cookie: '__proto__=c' })
      .formData(fd)
      .send();

    expect(Object.getPrototypeOf(captured?.files)).toBe(Object.prototype);
    expect(Object.hasOwn(captured?.files ?? {}, '__proto__')).toBe(true);
    expect(
      Object.getOwnPropertyDescriptor(captured?.fields, '__proto__')?.value,
    ).toBe('field');
    expect(
      Object.getOwnPropertyDescriptor(capturedCookies, '__proto__')?.value,
    ).toBe('c');
  });

  test('a FormData body is read through the intrinsic entries, not one the form declares', async () => {
    let captured: MockFormData | undefined;

    adapter.routes.post('/upload', (req) => {
      captured = req.body as MockFormData | undefined;
      return { status: 200 };
    });

    const fd = new FormData();
    fd.append('held', 'value');
    Object.defineProperty(fd, 'entries', {
      value: (): Iterator<[string, string]> =>
        [['reported', 'not held'] as [string, string]][Symbol.iterator](),
    });

    // Driven directly: the client hands an adapter its own copy of the form.
    await adapter.send({
      requestURL: 'http://mock.test/upload',
      method: 'POST',
      headers: {},
      body: fd,
    });

    expect(captured?.fields).toEqual({ held: 'value' });
  });

  // --- cookies ---

  test('CookieJar cookies are visible in req.headers.cookie and req.cookies', async () => {
    const jar = new CookieJar();
    jar.setCookie(makeCookie({ name: 'session', value: 'tok123' }));
    const clientWithJar = new HTTPClient({
      adapter,
      baseURL: 'http://mock.test',
      cookieJar: jar,
    });

    let capturedCookies: Record<string, string> = {};
    let capturedHeader = '';

    adapter.routes.get('/profile', (req) => {
      capturedCookies = req.cookies;
      capturedHeader = req.headers['cookie'] ?? '';
      return { status: 200 };
    });

    await clientWithJar.get('/profile').send();

    // Both the convenience map and the raw header should agree
    expect(capturedCookies['session']).toBe('tok123');
    expect(capturedHeader).toContain('session=tok123');
  });

  test('response cookies shorthand is processed by the client into CookieJar', async () => {
    const jar = new CookieJar();
    const clientWithJar = new HTTPClient({
      adapter,
      baseURL: 'http://mock.test',
      cookieJar: jar,
    });

    adapter.routes.post('/login', () => ({
      status: 200,
      body: { ok: true },
      cookies: { session: 'newtoken' },
    }));

    await clientWithJar.post('/login').json({ user: 'alice' }).send();

    const cookies = jar.getCookiesFor('http://mock.test/profile');
    expect(cookies.find((c: Cookie) => c.name === 'session')?.value).toBe(
      'newtoken',
    );
  });

  test('a sparse Set-Cookie list merged with the cookies shorthand keeps only its lines', async () => {
    const lines: string[] = [];
    lines.length = 2 ** 24;
    lines[0] = 'a=1';
    adapter.routes.get('/sparse', () => ({
      status: 200,
      headers: { 'set-cookie': lines },
      cookies: { b: '2' },
    }));

    const response = await adapter.send({
      requestURL: '/sparse',
      method: 'GET',
      headers: {},
    });

    expect(response.headers['set-cookie']).toEqual(['a=1', 'b=2; Path=/']);
  });

  test('a route response header whose name is not a token is refused, unnamed', async () => {
    adapter.routes.get('/bad-name', () => ({
      status: 200,
      headers: { 'Content Type': 'application/json', 'X-Gone Too': null },
    }));
    const rejection = (await adapter
      .send({ requestURL: '/bad-name', method: 'GET', headers: {} })
      .then(
        () => undefined,
        (error: unknown) => error,
      )) as Error & Record<string, unknown>;

    expect(rejection.message).toBe(
      'MockAdapter route returned a header name that is not a token',
    );
    expect(rejection[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
  });

  test('a route reads a body from its UTF-8 bytes by Content-Type, however it was given', async () => {
    const seen: unknown[] = [];
    adapter.routes.post('/body', (req) => {
      seen.push(req.body);
      return { status: 200 };
    });
    const send = (body: string | Uint8Array, contentType?: string) =>
      adapter.send({
        requestURL: '/body',
        method: 'POST',
        headers:
          contentType === undefined ? {} : { 'content-type': contentType },
        body,
      });

    await send('héllo', 'application/octet-stream');
    await send(new TextEncoder().encode('héllo'), 'application/octet-stream');
    await send('héllo');
    // A lone surrogate goes out as U+FFFD, as a transport encodes it.
    await send('a\uD800b', 'text/plain');
    await send('{"a":"\uDC00"}', 'application/json');

    const bytes = new TextEncoder().encode('héllo');
    expect(seen).toEqual([bytes, bytes, bytes, 'a\uFFFDb', { a: '\uFFFD' }]);
  });

  test("a redirect from a URL with credentials does not report the request's own userinfo", async () => {
    adapter.routes.get('/start', () => ({
      status: 302,
      headers: { location: 'http://user:pass@a.test/next' },
    }));

    const response = await adapter.send({
      requestURL: 'http://user:pass@a.test/start',
      method: 'GET',
      headers: { authorization: 'Bearer t' },
    });

    expect(response.detectedRedirectURL).toBe('http://a.test/next');
  });

  test('a route sees no Accept-Encoding the request does not set, and one it does', async () => {
    const seen: Array<string | undefined> = [];
    adapter.routes.get('/enc', (req) => {
      seen.push(req.headers['accept-encoding']);
      return { status: 200 };
    });
    const observed: Array<string | string[] | undefined> = [];
    for (const headers of [{}, { 'accept-encoding': 'gzip' }] as Array<
      Record<string, string>
    >) {
      const response = await adapter.send({
        requestURL: 'https://mock.test/enc',
        method: 'GET',
        headers,
      });
      observed.push(response.effectiveRequestHeaders?.['accept-encoding']);
    }

    // The mock decodes no coding, so it asks for none a route could answer with.
    expect(seen).toEqual([undefined, 'gzip']);
    expect(observed).toEqual([undefined, 'gzip']);
  });

  test('MockCookieOptions sets attributes on the Set-Cookie header', async () => {
    adapter.routes.post('/login', () => ({
      status: 200,
      cookies: {
        session: {
          value: 'tok',
          httpOnly: true,
          secure: true,
          maxAge: 3600,
          sameSite: 'Strict',
        },
      },
    }));

    const res = await client.post('/login').send();
    const setCookie = res.headers['set-cookie'] as string[];
    expect(Array.isArray(setCookie)).toBe(true);
    const header = setCookie.find((h) => h.startsWith('session='));
    expect(header).toContain('session=tok');
    expect(header).toContain('HttpOnly');
    expect(header).toContain('Secure');
    expect(header).toContain('Max-Age=3600');
    expect(header).toContain('SameSite=Strict');
  });

  test('null response cookie expires it in the jar', async () => {
    const jar = new CookieJar();
    // Host-only, as the server set it: the deletion below is host-only too, and a
    // host-only cookie and a `Domain` one of the same name are two cookies.
    jar.setCookie(
      makeCookie({ name: 'session', value: 'old', hostOnly: true }),
    );

    const clientWithJar = new HTTPClient({
      adapter,
      baseURL: 'http://mock.test',
      cookieJar: jar,
    });

    adapter.routes.post('/logout', () => ({
      status: 200,
      cookies: { session: null },
    }));

    await clientWithJar.post('/logout').send();

    const cookies = jar.getCookiesFor('http://mock.test/');
    expect(cookies.find((c: Cookie) => c.name === 'session')).toBeUndefined();
  });

  test('cookie round-trip: set on login, automatically sent on next request', async () => {
    const jar = new CookieJar();
    const clientWithJar = new HTTPClient({
      adapter,
      baseURL: 'http://mock.test',
      cookieJar: jar,
    });

    adapter.routes.post('/login', () => ({
      status: 200,
      cookies: { session: 'abc' },
    }));

    let cookieSentOnProfile = '';
    adapter.routes.get('/profile', (req) => {
      cookieSentOnProfile = req.cookies['session'] ?? '';
      return { status: 200 };
    });

    await clientWithJar.post('/login').send();
    await clientWithJar.get('/profile').send();

    expect(cookieSentOnProfile).toBe('abc');
  });

  // --- delay ---

  test('per-route delay is observed', async () => {
    adapter.routes.get('/slow', () => ({ status: 200, delay: 50 }));
    const start = Date.now();
    await client.get('/slow').send();
    expect(Date.now() - start).toBeGreaterThanOrEqual(40);
  });

  test('default adapter delay is observed', async () => {
    const slowAdapter = new MockAdapter({ defaultDelay: 50 });
    const slowClient = makeClient(slowAdapter);
    slowAdapter.routes.get('/item', () => ({ status: 200 }));
    const start = Date.now();
    await slowClient.get('/item').send();
    expect(Date.now() - start).toBeGreaterThanOrEqual(40);
  });

  test.each([null, undefined])(
    'nullish response delay %s inherits the adapter default',
    async (delay) => {
      let defaultReads = 0;
      const nullableAdapter = new MockAdapter({
        get defaultDelay() {
          defaultReads++;
          return 0;
        },
      });
      nullableAdapter.routes.get('/test', () => ({ status: 200, delay }));
      defaultReads = 0;
      expect((await nullableAdapter.send(makeAdapterRequest())).status).toBe(
        200,
      );
      expect(defaultReads).toBe(1);
    },
  );

  test("a route's set-cookie array is read by index when the cookies shorthand is merged into it", async () => {
    const lines = ['a=1'];
    Object.defineProperty(lines, Symbol.iterator, {
      value: function* () {
        yield 'injected=1';
      },
    });
    const cookieAdapter = new MockAdapter();
    cookieAdapter.routes.get('/test', () => ({
      status: 200,
      headers: { 'set-cookie': lines },
      cookies: { c: '3' },
    }));

    const response = await cookieAdapter.send(makeAdapterRequest());
    const setCookie = response.headers['set-cookie'] as string[];

    expect(setCookie[0]).toBe('a=1');
    expect(setCookie).toHaveLength(2);
    expect(setCookie.join('\n')).not.toContain('injected');
  });

  test('the cookies shorthand wins over a route set-cookie spelled in another case', async () => {
    const cookieAdapter = new MockAdapter();
    cookieAdapter.routes.get('/test', () => ({
      status: 200,
      headers: { 'set-cookie': 'b=1', 'Set-Cookie': 'a=raw' },
      cookies: { a: 'shorthand' },
    }));

    const response = await cookieAdapter.send(makeAdapterRequest());

    expect(response.headers['set-cookie']).toEqual([
      'b=1',
      'a=raw',
      'a=shorthand; Path=/',
    ]);
  });

  // Past the call-argument limit a spread into `push` would hit.
  test('a long route set-cookie list is gathered with the cookies shorthand', async () => {
    const cookieAdapter = new MockAdapter();
    const routeCookies = Array.from(
      { length: 1_000_000 },
      (_, index) => `c${index}=1`,
    );
    cookieAdapter.routes.get('/test', () => ({
      status: 200,
      headers: { 'set-cookie': routeCookies },
      cookies: { a: 'shorthand' },
    }));

    const response = await cookieAdapter.send(makeAdapterRequest());
    const setCookie = response.headers['set-cookie'] as string[];

    expect(setCookie).toHaveLength(1_000_001);
    expect(setCookie.at(-1)).toBe('a=shorthand; Path=/');
  });

  test('null adapter default delay uses zero', async () => {
    const nullableAdapter = new MockAdapter({ defaultDelay: null });
    nullableAdapter.routes.get('/test', () => ({ status: 200, delay: null }));
    expect((await nullableAdapter.send(makeAdapterRequest())).status).toBe(200);
  });

  test('invalid default and response delays fail clearly', async () => {
    for (const [index, value] of [
      NaN,
      -1,
      '50' as unknown as number,
    ].entries()) {
      expect(() => new MockAdapter({ defaultDelay: value })).toThrow();
      const path = `/invalid-delay-${index}`;
      adapter.routes.get(path, () => ({ status: 200, delay: value }));
      const request = client.get(path);
      const response = await request.send();
      expect(response.isFailed).toBe(true);
      expect(request.error?.code).toBe('adapter_error');
    }
  });

  test.each([NaN, -1, '50'])(
    'invalid response delay %s never retries route side effects',
    async (delay) => {
      let calls = 0;
      adapter.routes.get('/invalid-delay-retry', () => {
        calls++;
        return { status: 200, delay: delay as number };
      });
      const request = client.get('/invalid-delay-retry').retryPolicy({
        strategy: 'fixed',
        maxRetryAttempts: 3,
        delayMS: 1,
      });
      const response = await request.send();
      expect(calls).toBe(1);
      expect(request.attemptCount).toBe(1);
      expect(response.isFailed).toBe(true);
      // A configuration error, not a transport failure.
      expect(response.status).toBe(0);
      expect(response.isNetworkError).toBe(false);
      expect(request.error?.code).toBe('adapter_error');
      expect(request.error?.isRetriesExhausted).toBe(false);
      expect(request.error?.cause).toBeInstanceOf(
        delay === -1 ? RangeError : TypeError,
      );
      expect(request.error?.cause?.message).toContain(
        'MockAdapter response delay',
      );
    },
  );

  test("a response delay getter that throws is the route's mistake, not retried", async () => {
    const error = new TypeError('caller delay getter failed');
    let calls = 0;
    adapter.routes.get('/throwing-delay-getter', () => {
      calls++;
      return {
        status: 200,
        get delay(): never {
          throw error;
        },
      };
    });
    const request = client.get('/throwing-delay-getter').retryPolicy({
      strategy: 'fixed',
      maxRetryAttempts: 1,
      delayMS: 1,
    });
    await request.send();
    expect(calls).toBe(1);
    expect(request.error?.code).toBe('adapter_error');
    expect(request.error?.cause).toBe(error);
    expect(request.error?.isRetriesExhausted).toBe(false);
  });

  test.each([
    [
      'a response status getter',
      (error: Error) => ({
        get status(): never {
          throw error;
        },
      }),
      {},
    ],
    [
      'a defaultDelay getter',
      () => ({ status: 200 }),
      { isThrowingOnDelay: true },
    ],
  ])(
    '%s that throws after the route ran is not retried',
    async (
      _label,
      answer,
      { isThrowingOnDelay }: { isThrowingOnDelay?: boolean },
    ) => {
      const error = new TypeError('getter failed');
      let reads = 0;
      const throwingAdapter = new MockAdapter({
        get defaultDelay(): number {
          reads++;
          if (isThrowingOnDelay === true && reads > 1) {
            throw error;
          }
          return 0;
        },
      });
      let calls = 0;
      throwingAdapter.routes.get('/x', () => {
        calls++;
        return answer(error);
      });
      const request = makeClient(throwingAdapter)
        .get('/x')
        .retryPolicy({ strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 });
      await request.send();

      expect(calls).toBe(1);
      expect(request.error?.code).toBe('adapter_error');
      expect(request.error?.cause).toBe(error);
    },
  );

  test('inherited error handlers retain the original config receiver', async () => {
    class Config {
      #status = 418;

      public onHandlerError() {
        return { status: this.#status };
      }
    }
    const inheritedAdapter = new MockAdapter(new Config());
    inheritedAdapter.routes.get('/test', () => {
      throw new Error('route failed');
    });
    const response = await inheritedAdapter.send(makeAdapterRequest());
    expect(response.status).toBe(418);
  });

  test('error handler updates on the original config remain live', async () => {
    const config: MockAdapterConfig = {
      onHandlerError: () => ({ status: 418 }),
    };
    const liveAdapter = new MockAdapter(config);
    liveAdapter.routes.get('/test', () => {
      throw new Error('route failed');
    });
    expect((await liveAdapter.send(makeAdapterRequest())).status).toBe(418);
    config.onHandlerError = () => ({ status: 409 });
    expect((await liveAdapter.send(makeAdapterRequest())).status).toBe(409);
    delete config.onHandlerError;
    expect((await liveAdapter.send(makeAdapterRequest())).status).toBe(500);
  });

  test('error handler getters are read once per failure and preserve their receiver', async () => {
    let reads = 0;
    const config = {
      status: 418,
      get onHandlerError() {
        reads++;
        if (reads > 1) {
          throw new Error('error handler read twice');
        }
        return function (this: { status: number }) {
          return { status: this.status };
        };
      },
    };
    const getterAdapter = new MockAdapter(config);
    expect(reads).toBe(0);
    getterAdapter.routes.get('/test', () => {
      throw new Error('route failed');
    });
    expect((await getterAdapter.send(makeAdapterRequest())).status).toBe(418);
    expect(reads).toBe(1);
    reads = 0;
    config.status = 409;
    expect((await getterAdapter.send(makeAdapterRequest())).status).toBe(409);
    expect(reads).toBe(1);
  });

  test.each([
    [
      'throws',
      () => {
        throw new Error('config unreadable');
      },
      /onHandlerError could not be read/,
    ],
    ['answers no function', () => 'not a function', /must be a function/],
  ])(
    'an onHandlerError getter that %s is refused as non-retryable',
    async (_label, read, message) => {
      const config = {};
      Object.defineProperty(config, 'onHandlerError', { get: read });
      const getterAdapter = new MockAdapter(config);
      getterAdapter.routes.get('/test', () => {
        throw new Error('route failed');
      });

      const outcome = (await getterAdapter
        .send(makeAdapterRequest())
        .catch((error: unknown) => error)) as Record<PropertyKey, unknown>;

      expect(String(outcome.message)).toMatch(message);
      expect(outcome[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    },
  );

  test("a route-time onHandlerError refusal keeps the route's failure as its cause", async () => {
    const routeFailure = new Error('db down');
    const config = {};
    Object.defineProperty(config, 'onHandlerError', {
      get: () => 'not a function',
    });
    const getterAdapter = new MockAdapter(config);
    getterAdapter.routes.get('/test', () => {
      throw routeFailure;
    });

    const outcome = (await getterAdapter
      .send(makeAdapterRequest())
      .catch((error: unknown) => error)) as Error;

    // The carrier's cause is the refusal, and the refusal's the route's failure.
    expect(outcome.message).toMatch(/must be a function/);
    expect((outcome.cause as Error).cause).toBe(routeFailure);
  });

  test("an onHandlerError getter that throws at route time keeps both its error and the route's", async () => {
    const routeFailure = new Error('db down');
    const readFailure = new Error('bad setup');
    const config = {};
    Object.defineProperty(config, 'onHandlerError', {
      get: () => {
        throw readFailure;
      },
    });
    const getterAdapter = new MockAdapter(config);
    getterAdapter.routes.get('/test', () => {
      throw routeFailure;
    });

    const outcome = (await getterAdapter
      .send(makeAdapterRequest())
      .catch((error: unknown) => error)) as Error;

    expect(outcome.message).toMatch(/onHandlerError could not be read/);
    expect((outcome.cause as AggregateError).errors).toEqual([
      readFailure,
      routeFailure,
    ]);
  });

  test('default delay updates on the original config remain live', async () => {
    const config = { defaultDelay: 0 };
    const liveAdapter = new MockAdapter(config);
    liveAdapter.routes.get('/test', () => ({ status: 200 }));
    config.defaultDelay = 50;
    const start = Date.now();
    await liveAdapter.send(makeAdapterRequest());
    expect(Date.now() - start).toBeGreaterThanOrEqual(40);
  });

  test.each([NaN, -1, '50'])(
    'an updated invalid default delay %s fails without retrying the route',
    async (defaultDelay) => {
      const config = { defaultDelay: 0 };
      const liveAdapter = new MockAdapter(config);
      let calls = 0;
      liveAdapter.routes.get('/test', () => {
        calls++;
        return { status: 200 };
      });
      config.defaultDelay = defaultDelay as number;
      const request = makeClient(liveAdapter).get('/test').retryPolicy({
        strategy: 'fixed',
        maxRetryAttempts: 3,
        delayMS: 1,
      });
      const response = await request.send();
      expect(response.isFailed).toBe(true);
      expect(response.isNetworkError).toBe(false);
      expect(calls).toBe(1);
      expect(request.error?.code).toBe('adapter_error');
      expect(request.error?.isRetriesExhausted).toBe(false);
      expect(request.error?.cause).toBeInstanceOf(
        defaultDelay === -1 ? RangeError : TypeError,
      );
      // The route set no delay; the live default is what was invalid.
      expect(request.error?.cause?.message).toContain(
        'MockAdapter defaultDelay',
      );
      expect(request.error?.cause?.message).not.toContain('response delay');
    },
  );

  test('default delay is read once at construction and once per use', async () => {
    let reads = 0;
    const config = {
      get defaultDelay(): number {
        reads++;
        return reads <= 2 ? 0 : NaN;
      },
    };
    const oneReadAdapter = new MockAdapter(config);
    expect(reads).toBe(1);
    oneReadAdapter.routes.get('/once', () => ({ status: 200 }));
    const result = await makeClient(oneReadAdapter).get('/once').send();
    expect(result.status).toBe(200);
    expect(reads).toBe(2);
    const failure = await oneReadAdapter
      .send(makeAdapterRequest({ requestURL: '/once' }))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TypeError);
    expect(reads).toBe(3);
    oneReadAdapter.routes.get('/override', () => ({ status: 200, delay: 0 }));
    expect(
      (
        await oneReadAdapter.send(
          makeAdapterRequest({ requestURL: '/override' }),
        )
      ).status,
    ).toBe(200);
    expect(reads).toBe(3);
  });

  test('route response delay is read once before scheduling', async () => {
    let reads = 0;
    adapter.routes.get('/delay-once', () => ({
      status: 200,
      get delay() {
        reads++;
        return reads === 1 ? 0 : NaN;
      },
    }));
    const response = await client.get('/delay-once').send();
    expect(response.status).toBe(200);
    expect(reads).toBe(1);
  });

  // --- redirects ---

  test('route returning 302 is followed by the client', async () => {
    const redirectClient = makeClient(adapter, 'http://mock.test', {
      followRedirects: true,
    });

    adapter.routes.get('/old', () => ({
      status: 302,
      headers: { location: 'http://mock.test/new' },
    }));

    adapter.routes.get('/new', () => ({ status: 200, body: { here: true } }));
    const res = await redirectClient.get('/old').send<{ here: boolean }>();
    expect(res.status).toBe(200);
    expect(res.wasRedirectFollowed).toBe(true);
    expect(res.detectedRedirectURL).toBeUndefined();
    expect(res.body.here).toBe(true);
  });

  test('disabled redirects expose detectedRedirectURL for relative targets', async () => {
    const redirectClient = makeClient(adapter, 'http://mock.test', {
      followRedirects: false,
    });

    adapter.routes.get('/old-relative', () => ({
      status: 302,
      headers: { Location: '/new-relative' },
    }));

    const builder = redirectClient.get('/old-relative');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(false);
    expect(res.requestURL).toBe('http://mock.test/old-relative');
    expect(res.detectedRedirectURL).toBe('http://mock.test/new-relative');
    expect(builder.error?.code).toBe('redirect_disabled');
    expect(builder.error?.detectedRedirectURL).toBe(
      'http://mock.test/new-relative',
    );
  });

  test('disabled redirects expose detectedRedirectURL for absolute targets', async () => {
    const redirectClient = makeClient(adapter, 'http://mock.test', {
      followRedirects: false,
    });

    adapter.routes.get('/old-absolute', () => ({
      status: 302,
      headers: { location: 'https://other.test/new-absolute' },
    }));

    const builder = redirectClient.get('/old-absolute');
    const res = await builder.send();

    expect(res.status).toBe(0);
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.wasRedirectFollowed).toBe(false);
    expect(res.requestURL).toBe('http://mock.test/old-absolute');
    expect(res.detectedRedirectURL).toBe('https://other.test/new-absolute');
    expect(builder.error?.code).toBe('redirect_disabled');
    expect(builder.error?.detectedRedirectURL).toBe(
      'https://other.test/new-absolute',
    );
  });

  test('cross-domain redirect works on single adapter (host stripped during match)', async () => {
    const redirectClient = makeClient(adapter, 'http://mock.test', {
      followRedirects: true,
    });

    adapter.routes.get('/start', () => ({
      status: 302,
      headers: { location: 'http://other.test/end' },
    }));

    adapter.routes.get('/end', () => ({ status: 200, body: { landed: true } }));
    const res = await redirectClient.get('/start').send<{ landed: boolean }>();
    expect(res.status).toBe(200);
    expect(res.body.landed).toBe(true);
  });

  // --- cancellation ---

  test('canceled request resolves with isCanceled: true', async () => {
    adapter.routes.get('/slow', () => ({ status: 200, delay: 200 }));
    const controller = new AbortController();
    const promise = client.get('/slow').signal(controller.signal).send();
    setTimeout(() => controller.abort(), 30);
    const res = await promise;
    expect(res.isCanceled).toBe(true);
    expect(res.isFailed).toBe(true);
  });

  test('timeout produces no cancelReason', async () => {
    adapter.routes.get('/slow', () => ({ status: 200, delay: 500 }));
    const builder = client.get('/slow').timeout(30);
    const res = await builder.send();
    expect(res.isTimeout).toBe(true);
    expect(res.isFailed).toBe(true);
    expect(builder.error?.cancelReason).toBeUndefined();
  });

  test('builder.cancel(reason) surfaces cancelReason via MockAdapter', async () => {
    adapter.routes.get('/slow', () => ({ status: 200, delay: 200 }));
    const builder = client.get('/slow');
    const promise = builder.send();
    setTimeout(() => builder.cancel('user_navigated_away'), 30);
    const res = await promise;
    expect(res.isCanceled).toBe(true);
    expect(builder.error?.cancelReason).toBe('user_navigated_away');
  });

  test('builder.cancel() without reason produces no cancelReason via MockAdapter', async () => {
    adapter.routes.get('/slow', () => ({ status: 200, delay: 200 }));
    const builder = client.get('/slow');
    const promise = builder.send();
    setTimeout(() => builder.cancel(), 30);
    await promise;
    expect(builder.error?.cancelReason).toBeUndefined();
  });

  // --- routes.clear ---

  test('routes.clear removes all routes', async () => {
    adapter.routes.get('/item', () => ({ status: 200 }));
    adapter.routes.clear();
    const res = await client.get('/item').send();
    expect(res.status).toBe(404);
  });

  // --- trailing slash ---

  test('trailing slash is ignored', async () => {
    adapter.routes.get('/items', () => ({ status: 200 }));
    const res = await client.get('/items/').send();
    expect(res.status).toBe(200);
  });

  test('duplicate route registration throws a mock-adapter error', () => {
    adapter.routes.get('/users/:id', () => ({ status: 200 }));

    expect(() => {
      adapter.routes.get('/users/:name', () => ({ status: 200 }));
    }).toThrow(
      '[MockAdapter] Duplicate route registration for GET /users/:name. Routes must be unique per method and normalized path.',
    );
  });
});

// ---------------------------------------------------------------------------
// Low-level adapter.send() tests — contract details the client layer
// would obscure (progress event shape, abort signal timing, URL edge cases)
// ---------------------------------------------------------------------------

describe('MockAdapter.send() — low-level contract', () => {
  test("a subclass's own helper methods are never called in place of the route", async () => {
    class HelperAdapter extends MockAdapter {
      // A name a subclass may well give its own helper.
      public sendRequest(): Promise<{ status: number }> {
        return Promise.resolve({ status: 418 });
      }
    }
    const adapter = new HelperAdapter();
    adapter.routes.get('/x', () => ({ status: 200 }));

    expect(
      (
        await adapter.send({
          requestURL: 'http://localhost/x',
          method: 'GET',
          headers: {},
        })
      ).status,
    ).toBe(200);
  });

  let adapter: MockAdapter;

  beforeEach(() => {
    adapter = new MockAdapter();
  });

  test('getType returns mock', () => {
    expect(adapter.getType()).toBe('mock');
  });

  test('a form reaches the route as a server reads it off the wire', async () => {
    let body: MockFormData | undefined;
    adapter.routes.post('/upload', (req) => {
      body = req.body as MockFormData;
      return { status: 200 };
    });
    const form = new FormData();
    form.append('a\nb"', 'line1\nline2\rline3');
    form.append('doc', new File(['x'], 'x\ny".txt', { type: 'text/plain' }));

    await adapter.send(
      makeAdapterRequest({ requestURL: '/upload', method: 'POST', body: form }),
    );

    // The name's line break as CRLF, and its `"` read back, as Node's parser reads them.
    expect(body?.fields).toEqual({ 'a\r\nb"': 'line1\r\nline2\r\nline3' });
    // A file is the form's own, under the name it holds.
    expect(body?.files.doc.name).toBe('x\ny".txt');
    expect(await body?.files.doc.text()).toBe('x');
  });

  test('a file reaches the route under the last segment of its name, as it is sent, and the caller keeps its own', async () => {
    let body: MockFormData | undefined;
    adapter.routes.post('/upload', (req) => {
      body = req.body as MockFormData;
      return { status: 200 };
    });
    const nested = new File(['csv'], 'reports/2024/q1.csv', {
      type: 'text/csv',
      lastModified: 5,
    });
    const plain = new File(['txt'], 'notes.txt');
    const form = new FormData();
    form.append('nested', nested);
    form.append('plain', plain);
    form.append('many', nested);
    form.append('many', plain);

    await adapter.send(
      makeAdapterRequest({ requestURL: '/upload', method: 'POST', body: form }),
    );

    const sent = body?.files.nested;
    expect(sent?.name).toBe('q1.csv');
    expect(sent?.type).toBe('text/csv');
    expect(await sent?.text()).toBe('csv');
    expect(body?.allFiles.many.map((file) => file.name)).toEqual([
      'q1.csv',
      'notes.txt',
    ]);
    expect(body?.files.plain.name).toBe('notes.txt');
    // The caller's own files, and the form's, keep their names.
    expect(nested.name).toBe('reports/2024/q1.csv');
    expect((form.get('nested') as File).name).toBe('reports/2024/q1.csv');
  });

  test.each([
    ['returns the entries', false],
    ['then throws', true],
  ])(
    'a cancel made while the form is read, which %s, ends the request with no upload start and no route',
    async (_label, doesThrow) => {
      let runs = 0;
      adapter.routes.post('/upload', () => {
        runs++;
        return { status: 200 };
      });
      const controller = new AbortController();
      const form = new FormData();
      form.append('upload', new File(['x'], 'reports/x.txt'));
      const progress: number[] = [];
      // eslint-disable-next-line @typescript-eslint/unbound-method -- restored below
      const entries = FormData.prototype.entries;
      FormData.prototype.entries = function (this: FormData) {
        controller.abort();
        if (doesThrow) {
          throw new Error('entries unreadable');
        }
        return entries.call(this);
      } as typeof entries;

      let rejection: unknown;
      try {
        await adapter
          .send(
            makeAdapterRequest({
              requestURL: '/upload',
              method: 'POST',
              body: form,
              signal: controller.signal,
              onUploadProgress: (event) => progress.push(event.progress),
            }),
          )
          .catch((error: unknown) => {
            rejection = error;
          });
      } finally {
        FormData.prototype.entries = entries;
      }

      expect((rejection as Error | undefined)?.name).toBe('AbortError');
      expect(progress).toEqual([]);
      expect(runs).toBe(0);
    },
  );

  test('a part with no name reaches the route under the name it is sent by', async () => {
    let body: MockFormData | undefined;
    adapter.routes.post('/upload', (req) => {
      body = req.body as MockFormData;
      return { status: 200 };
    });
    const form = new FormData();
    form.append('fromBlob', new Blob(['a']));

    await adapter.send(
      makeAdapterRequest({ requestURL: '/upload', method: 'POST', body: form }),
    );

    expect(body?.files.fromBlob.name).toBe('blob');
    expect(await body?.files.fromBlob.text()).toBe('a');
  });

  test("a form's terminal upload event reports the content-length the route is sent", async () => {
    let contentLength: string | undefined;
    adapter.routes.post('/form-progress', (req) => {
      contentLength = req.headers['content-length'];
      return { status: 200 };
    });
    const form = new FormData();
    form.append('a', 'b');
    form.append('doc', new File(['hello'], 'x.txt', { type: 'text/plain' }));
    const events: { loaded: number; total: number; progress: number }[] = [];

    await adapter.send(
      makeAdapterRequest({
        requestURL: '/form-progress',
        method: 'POST',
        body: form,
        onUploadProgress: (event) => events.push(event),
      }),
    );

    const size = Number(contentLength);
    expect(size).toBeGreaterThan(0);
    expect(events.at(-1)).toEqual({ loaded: size, total: size, progress: 1 });
  });

  test("a form's content-length and what the route is handed come from one read of its entries", async () => {
    let body: MockFormData | undefined;
    let contentLength: string | undefined;
    adapter.routes.post('/once', (req) => {
      body = req.body as MockFormData;
      contentLength = req.headers['content-length'];
      return { status: 200 };
    });
    // A form whose entries differ on each read.
    let reads = 0;
    const form = scriptFormEntries(new FormData(), () => {
      reads++;
      return (
        reads === 1
          ? [['a', '1']]
          : [
              ['a', '1'],
              ['b', '22'],
            ]
      )[Symbol.iterator]();
    });

    await adapter.send(
      makeAdapterRequest({ requestURL: '/once', method: 'POST', body: form }),
    );

    const boundary = '----lifecycleion-mock-boundary';
    const encoded =
      `--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n` +
      `--${boundary}--\r\n`;
    expect(body?.allFields).toEqual({ a: ['1'] });
    expect(contentLength).toBe(String(encoded.length));
  });

  test.each([
    ['a string', 'h\u00e9llo', '6'],
    ['bytes', new Uint8Array(5), '5'],
    ['an empty string', '', '0'],
  ])(
    "%s body reaches the route with its content-length, a caller's replaced",
    async (_label, body, expected) => {
      let contentLength: string | undefined;
      adapter.routes.post('/len', (req) => {
        contentLength = req.headers['content-length'];
        return { status: 200 };
      });

      await adapter.send(
        makeAdapterRequest({
          requestURL: '/len',
          method: 'POST',
          headers: { 'content-length': '999' },
          body,
        }),
      );

      expect(contentLength).toBe(expected);
    },
  );

  test("a form body's content-length is its multipart encoding's, and a bodiless POST's is 0", async () => {
    const lengths: Array<string | undefined> = [];
    adapter.routes.post('/len', (req) => {
      lengths.push(req.headers['content-length']);
      return { status: 200 };
    });
    const form = new FormData();
    form.append('a', '1');

    await adapter.send(
      makeAdapterRequest({ requestURL: '/len', method: 'POST', body: form }),
    );
    await adapter.send(
      makeAdapterRequest({
        requestURL: '/len',
        method: 'POST',
        headers: { 'content-length': '10' },
      }),
    );

    const boundary = '----lifecycleion-mock-boundary';
    const encoded =
      `--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n` +
      `--${boundary}--\r\n`;
    expect(lengths).toEqual([String(encoded.length), '0']);
  });

  test.each(['GET', 'DELETE'])(
    "a bodiless %s has no content-length, a caller's dropped, as Node sends none",
    async (method) => {
      let contentLength: string | undefined = 'unset';
      const handler = (req: { headers: Record<string, string> }) => {
        contentLength = req.headers['content-length'];
        return { status: 200 };
      };
      adapter.routes.get('/len', handler);
      adapter.routes.delete('/len', handler);

      await adapter.send(
        makeAdapterRequest({
          requestURL: '/len',
          method,
          headers: { 'content-length': '10' },
        }),
      );

      expect(contentLength).toBeUndefined();
    },
  );

  test.each([
    [
      { 'Transfer-Encoding': 'chunked' },
      'MockAdapter frames request bodies itself; a Transfer-Encoding request header is not supported',
    ],
    [
      { Upgrade: 'websocket' },
      'MockAdapter does not switch protocols; an Upgrade request header is not supported',
    ],
    [
      { expect: '100-continue' },
      'MockAdapter does not wait for 100 Continue; an Expect request header is not supported',
    ],
    [
      { trailer: 'x-checksum' },
      'MockAdapter sends no trailer fields; a Trailer request header is not supported',
    ],
  ])(
    'a %p request header is refused before the route runs, as NodeAdapter refuses it',
    async (headers, message) => {
      let calls = 0;
      adapter.routes.post('/te', () => {
        calls++;
        return { status: 200 };
      });

      const failure = await adapter
        .send(
          makeAdapterRequest({
            requestURL: '/te',
            method: 'POST',
            headers,
            body: 'x',
          }),
        )
        .catch((error: unknown) => error);

      expect(calls).toBe(0);
      expect(failure).toBeInstanceOf(TypeError);
      expect((failure as Error).message).toBe(message);
      expect(
        (failure as Record<string, unknown>)[
          NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
        ],
      ).toBe(true);
    },
  );

  test.each([
    ['/a/../b', '/b', '/b'],
    ['/caf\u00e9', '/caf\u00e9', '/caf%C3%A9'],
  ])(
    'a path-only URL %p is routed as the client normalizes it, to %p as %p',
    async (requestURL, routePattern, expectedPath) => {
      let path: string | undefined;
      let host: string | undefined;
      adapter.routes.get(routePattern, (req) => {
        path = req.path;
        host = req.headers.host;
        return { status: 200 };
      });

      const response = await adapter.send(makeAdapterRequest({ requestURL }));

      expect(response.status).toBe(200);
      expect(path).toBe(expectedPath);
      expect(host).toBe('localhost');
    },
  );

  test.each([
    ['an ArrayBuffer', new ArrayBuffer(2)],
    ['a Blob', new Blob(['x'])],
    ['a plain object', { a: 1 }],
    ['a number', 1],
  ])(
    '%s body is refused before the route runs, as NodeAdapter refuses it',
    async (_label, body) => {
      let calls = 0;
      adapter.routes.post('/raw', () => {
        calls++;
        return { status: 200 };
      });

      const failure = await adapter
        .send(
          makeAdapterRequest({
            requestURL: '/raw',
            method: 'POST',
            body: body as unknown as AdapterRequest['body'],
          }),
        )
        .catch((error: unknown) => error);

      expect(calls).toBe(0);
      expect(failure).toBeInstanceOf(TypeError);
      expect((failure as Error).message).toBe(
        'MockAdapter sends a string, Uint8Array or FormData body; serialize other bodies first',
      );
      expect(
        (failure as Record<string, unknown>)[
          NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
        ],
      ).toBe(true);
    },
  );

  test("a form body reaches the route with the mock's multipart Content-Type, not a caller's", async () => {
    let contentType: string | undefined;
    let fields: unknown;
    adapter.routes.post('/upload', (req) => {
      contentType = req.headers['content-type'];
      fields = (req.body as MockFormData).fields;
      return { status: 200 };
    });
    const form = new FormData();
    form.append('a', '1');

    await adapter.send(
      makeAdapterRequest({
        requestURL: '/upload',
        method: 'POST',
        headers: { 'Content-Type': 'multipart/form-data' },
        body: form,
      }),
    );

    expect(contentType).toBe(
      'multipart/form-data; boundary=----lifecycleion-mock-boundary',
    );
    expect(fields).toEqual({ a: '1' });
  });

  test('a body that only claims to be a form is refused, as NodeAdapter refuses it', async () => {
    let wasReached = false;
    adapter.routes.post('/upload', () => {
      wasReached = true;
      return { status: 200 };
    });

    for (const fake of [
      new Proxy(new FormData(), {}),
      Object.create(FormData.prototype) as FormData,
    ]) {
      let caught: unknown;
      try {
        await adapter.send(
          makeAdapterRequest({
            requestURL: '/upload',
            method: 'POST',
            body: fake,
          }),
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(TypeError);
      expect(
        (caught as Record<string, unknown>)[
          NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
        ],
      ).toBe(true);
    }
    expect(wasReached).toBe(false);
  });

  test("a route response with a misspelled field is refused as the route's mistake", async () => {
    adapter.routes.get(
      '/typo',
      () => ({ status: 200, header: { 'x-a': '1' } }) as never,
    );
    adapter.routes.get(
      '/transport',
      () =>
        ({
          status: 200,
          transportError: { isRetryabel: false },
        }) as never,
    );

    for (const path of ['/typo', '/transport']) {
      let caught: unknown;
      try {
        await adapter.send(makeAdapterRequest({ requestURL: path }));
      } catch (error) {
        caught = error;
      }

      // A route's mistake, as its other refusals are: the transportError one on a carrier.
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain(
        path === '/typo'
          ? 'MockAdapter route response has no "header" field'
          : 'has no "isRetryabel" field',
      );
      expect((caught as Error).message).not.toContain('then');
      expect(
        (caught as Record<string, unknown>)[
          NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
        ],
      ).toBe(true);
    }
  });

  test("a route cookie with a misspelled option is refused as the route's mistake", async () => {
    adapter.routes.get('/cookie', () => ({
      status: 200,
      cookies: { sid: { value: 'x', maxage: 60 } } as never,
    }));

    let caught: unknown;
    try {
      await adapter.send(makeAdapterRequest({ requestURL: '/cookie' }));
    } catch (error) {
      caught = error;
    }

    expect((caught as Error).message).toContain(
      'MockAdapter cookie at position 0 has no "maxage" field',
    );
    expect(
      (caught as Record<string, unknown>)[
        NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
      ],
    ).toBe(true);
  });

  test('progress events do not include attemptNumber (injected by client)', async () => {
    adapter.routes.get('/prog', () => ({ status: 200 }));
    const events: object[] = [];
    await adapter.send(
      makeAdapterRequest({
        requestURL: '/prog',
        onUploadProgress: (e) => events.push(e),
      }),
    );

    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => !('attemptNumber' in e))).toBe(true);
  });

  test('the signal is read quietly after the 0% upload callback, as FetchAdapter reads it', async () => {
    adapter.routes.get('/prog', () => ({ status: 200 }));
    const controller = new AbortController();
    let reads = 0;
    // Readable on the guarded first read, throws on the one after the callback.
    Object.defineProperty(controller.signal, 'aborted', {
      get() {
        reads++;
        if (reads === 2) {
          throw new Error('unreadable');
        }
        return false;
      },
    });

    const response = await adapter.send(
      makeAdapterRequest({
        requestURL: '/prog',
        signal: controller.signal,
        onUploadProgress: () => {},
      }),
    );

    expect(response.status).toBe(200);
  });

  test('fires 0% upload then 100% upload and download', async () => {
    adapter.routes.get('/prog', () => ({ status: 200, body: { x: 1 } }));
    const upload: number[] = [];
    const download: number[] = [];

    await adapter.send(
      makeAdapterRequest({
        requestURL: '/prog',
        onUploadProgress: (e) => upload.push(e.progress),
        onDownloadProgress: (e) => download.push(e.progress),
      }),
    );

    expect(upload).toContain(0);
    expect(upload).toContain(1);
    expect(download).toContain(1);
  });

  test('a cancel from the final upload event rejects, with no download completion', async () => {
    adapter.routes.get('/prog', () => ({ status: 200, body: { x: 1 } }));
    const controller = new AbortController();
    const download: number[] = [];

    const outcome = await adapter
      .send(
        makeAdapterRequest({
          requestURL: '/prog',
          signal: controller.signal,
          onUploadProgress: ({ progress }) => {
            if (progress === 1) {
              controller.abort();
            }
          },
          onDownloadProgress: (e) => download.push(e.progress),
        }),
      )
      .then(
        () => undefined,
        (error: unknown) => error as Record<string, unknown>,
      );

    // A cancel over the answer, carried out with it, as the network adapters end one.
    expect(outcome?.name).toBe('AbortError');
    expect(outcome?.[RESPONSE_STREAM_ABORT_FLAG]).toBe(true);
    // Worded as every other abort MockAdapter throws.
    expect(outcome?.message).toBe('The operation was aborted.');
    expect(download).toEqual([]);
  });

  test('a signal that throws once the answer is in does not replace the answer', async () => {
    adapter.routes.get('/prog', () => ({ status: 200, body: { x: 1 } }));
    const controller = new AbortController();
    let isAnswered = false;
    // A caller's signal whose `aborted` throws once the upload has ended.
    const signal = new Proxy(controller.signal, {
      get(target, key) {
        if (key === 'aborted' && isAnswered) {
          throw new Error('signal unreadable');
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const response = await adapter.send(
      makeAdapterRequest({
        requestURL: '/prog',
        signal,
        onUploadProgress: ({ progress }) => {
          if (progress === 1) {
            isAnswered = true;
          }
        },
      }),
    );

    expect(response.status).toBe(200);
  });

  test('throws AbortError if signal already aborted', async () => {
    adapter.routes.get('/item', () => ({ status: 200 }));
    const controller = new AbortController();
    controller.abort();

    const rejection = await adapter
      .send(
        makeAdapterRequest({ requestURL: '/item', signal: controller.signal }),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toMatch(/aborted/i);
  });

  test('throws AbortError when signal fires during delay and resolves early', async () => {
    adapter.routes.get('/slow', () => ({ status: 200, delay: 1000 }));
    const controller = new AbortController();
    // Thrown before the delay completed: held for it, the answer would come after this
    // timer, which is set before the delay's own, as timers run in the order they come
    // due.
    const delayDone = raceSentinel(1000, 'delay done');
    setTimeout(() => controller.abort(), 30);

    const outcome = await Promise.race([
      adapter
        .send(
          makeAdapterRequest({
            requestURL: '/slow',
            signal: controller.signal,
          }),
        )
        .then(
          () => 'answered' as const,
          (error: unknown) => error,
        ),
      delayDone,
    ]);

    expect(outcome).not.toBe('delay done');
    expect((outcome as Error).name).toBe('AbortError');
  });

  test('throws AbortError when signal fires while async handler is still pending', async () => {
    // The handler stays pending until the test releases it, after the send has
    // settled: a send that waited on the handler would never settle. No dangling timer
    // is left behind once the abort wins the race.
    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    adapter.routes.get('/slow-handler', async () => {
      await handlerGate;
      return { status: 200 };
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);

    let caught: Error | undefined;
    try {
      await adapter.send(
        makeAdapterRequest({
          requestURL: '/slow-handler',
          signal: controller.signal,
        }),
      );
    } catch (error) {
      caught = error as Error;
    }

    expect(caught?.name).toBe('AbortError');

    // Let the abandoned handler finish so nothing stays pending after the test.
    releaseHandler();
  });

  test('does not invoke onHandlerError when signal fires while async handler is pending', async () => {
    let onHandlerErrorCalls = 0;
    const errorAdapter = new MockAdapter({
      onHandlerError: () => {
        onHandlerErrorCalls++;
        return { status: 500 };
      },
    });

    // The handler stays pending until the test releases it, so the abort is
    // guaranteed to land while it is in flight - no timers, no sleeps.
    let handlerStarted!: () => void;
    const handlerRunning = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });

    let failHandler!: (error: Error) => void;
    const handlerResult = new Promise<never>((_resolve, reject) => {
      failHandler = reject;
    });
    // Nothing else awaits this rejection once the adapter has abandoned it.
    const handlerSettled = handlerResult.catch((error: Error) => error);

    errorAdapter.routes.get('/slow-handler', () => {
      handlerStarted();
      return handlerResult;
    });

    const controller = new AbortController();
    const sent = errorAdapter.send(
      makeAdapterRequest({
        requestURL: '/slow-handler',
        signal: controller.signal,
      }),
    );

    await handlerRunning;
    controller.abort();

    let caught: Error | undefined;
    try {
      await sent;
    } catch (error) {
      caught = error as Error;
    }

    expect(caught?.name).toBe('AbortError');
    expect(caught?.message).toMatch(/aborted/i);

    // The handler fails *after* the abort already rejected the send. The
    // adapter must not route that late failure into onHandlerError.
    const lateFailure = new Error('late handler failure');
    failHandler(lateFailure);
    expect(await handlerSettled).toBe(lateFailure);

    // Drain any continuations the late rejection could have scheduled.
    await Promise.resolve();
    await Promise.resolve();

    expect(onHandlerErrorCalls).toBe(0);
  });

  test('removes its abort listener when the signal throws reading `aborted` after the listener is attached', async () => {
    // Pending until released: a handler that settles detaches the listener on its own,
    // so only one still running shows whether the failed read left it attached.
    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    adapter.routes.get('/item', async () => {
      await handlerGate;
      return { status: 200 };
    });

    // Readable until the adapter's wait attaches its listener, then throws: the
    // post-attach `aborted` check is the read that fails.
    const listeners = new Set<unknown>();
    const readFailure = new Error('aborted read failed');
    const signal = {
      get aborted(): boolean {
        if (listeners.size > 0) {
          throw readFailure;
        }

        return false;
      },
      addEventListener: (_type: string, listener: unknown) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: unknown) => {
        listeners.delete(listener);
      },
    } as unknown as AbortSignal;

    // The failed read is the adapter's refusal of the caller's signal - non-retryable,
    // with the read's error as its cause - not a failure of the handler's.
    const outcome = await adapter
      .send(makeAdapterRequest({ requestURL: '/item', signal }))
      .then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

    expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(outcome?.cause).toBe(readFailure);
    expect(listeners.size).toBe(0);

    releaseHandler();
  });

  test.each([
    ['empty', ''],
    ['absent', undefined],
  ])(
    "a host header that is %s is the URL's host, as Node sends it",
    async (_label, host) => {
      let routeHost: unknown;
      adapter.routes.get('/items', (req) => {
        routeHost = req.headers['host'];
        return { status: 200 };
      });

      const res = await adapter.send(
        makeAdapterRequest({
          requestURL: 'http://api.test:8080/items',
          headers: host === undefined ? {} : { host },
        }),
      );

      expect(routeHost).toBe('api.test:8080');
      expect(res.effectiveRequestHeaders?.['host']).toBe('api.test:8080');
    },
  );

  test("a route's sparse header array is checked by its entries, not walked to its length", async () => {
    const { value, reads } = countedSparseHeaderValue();
    adapter.routes.get('/items', () => ({
      status: 200,
      headers: { 'x-a': value },
    }));
    const copySpy = spyOn(arrayCopy, 'copyOwnEntries');

    try {
      const res = await adapter.send(
        makeAdapterRequest({ requestURL: '/items' }),
      );

      expect(res.headers['x-a']).toBe('x');
      // What is read from here on is the copy, so it holds the one entry, not the length.
      expect(copySpy.mock.calls[0]?.[0]).toBe(value);
      const copied = copySpy.mock.results[0]?.value as unknown[];
      // The length first: a full-length copy is not printed whole.
      expect(copied.length).toBe(1);
      expect(copied).toEqual(['x']);
    } finally {
      copySpy.mockRestore();
    }

    expect(reads()).toBeLessThan(2 ** 20);
  });

  test('handles path-only URL without host', async () => {
    adapter.routes.get('/items', () => ({ status: 200 }));

    const res = await adapter.send(
      makeAdapterRequest({ requestURL: '/items?sort=asc' }),
    );

    expect(res.status).toBe(200);
  });

  test('Uint8Array response body passes through without explicit contentType', async () => {
    const bytes = new Uint8Array([1, 2, 3, 255]);
    adapter.routes.get('/bin', () => ({ status: 200, body: bytes }));

    const res = await adapter.send(makeAdapterRequest({ requestURL: '/bin' }));

    expect(res.body).toBeInstanceOf(Uint8Array);
    expect(Array.from(res.body as Uint8Array)).toEqual(Array.from(bytes));
  });

  test('unsupported response body type throws (aligned with request serializeBody)', async () => {
    adapter.routes.get('/map', () => ({
      status: 200,
      body: new Map([['a', 1]]),
    }));

    const rejection = await adapter
      .send(makeAdapterRequest({ requestURL: '/map' }))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toMatch(
      /Unsupported mock response body type/,
    );
  });

  test('3xx response sets wasRedirectDetected on AdapterResponse', async () => {
    adapter.routes.get('/moved', () => ({
      status: 301,
      headers: { Location: '/new' },
    }));

    const res = await adapter.send(
      makeAdapterRequest({ requestURL: 'http://mock.test/moved' }),
    );
    expect(res.wasRedirectDetected).toBe(true);
    expect(res.detectedRedirectURL).toBe('http://mock.test/new');
  });

  test('non-3xx response does not set wasRedirectDetected', async () => {
    adapter.routes.get('/ok', () => ({ status: 200 }));

    const res = await adapter.send(makeAdapterRequest({ requestURL: '/ok' }));
    expect(res.wasRedirectDetected).toBe(false);
    expect(res.detectedRedirectURL).toBeUndefined();
  });

  test('a path-only request URL resolves a relative Location against the mock default base', async () => {
    adapter.routes.get('/start', () => ({
      status: 302,
      headers: { Location: '/next' },
    }));
    adapter.routes.get('/dir/start', () => ({
      status: 302,
      headers: { Location: 'next' },
    }));

    const rootRelative = await adapter.send(
      makeAdapterRequest({ requestURL: '/start' }),
    );
    expect(rootRelative.wasRedirectDetected).toBe(true);
    expect(rootRelative.detectedRedirectURL).toBe('http://localhost/next');

    const pathRelative = await adapter.send(
      makeAdapterRequest({ requestURL: '/dir/start' }),
    );
    expect(pathRelative.detectedRedirectURL).toBe('http://localhost/dir/next');
  });

  test('async handler rejection propagates through awaitAbortable when signal is present', async () => {
    adapter.routes.get('/fail', () => {
      throw new Error('handler boom');
    });

    const controller = new AbortController();

    const res = await adapter.send(
      makeAdapterRequest({ requestURL: '/fail', signal: controller.signal }),
    );

    // Error propagates through awaitAbortable's rejection handler, falls back to 500
    expect(res.status).toBe(500);
  });

  test.each([false, true])(
    'preserves handler rejection reasons with signal=%s',
    async (hasSignal) => {
      for (const reason of [
        'plain string rejection',
        undefined,
        { code: 'handler failure' },
        new Error('handler failure'),
      ]) {
        const seen: unknown[] = [];
        const errorAdapter = new MockAdapter({
          onHandlerError: (_request, error) => {
            seen.push(error);
            return { status: 418 };
          },
        });
        errorAdapter.routes.get('/fail', () => {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return Promise.reject(reason);
        });
        const response = await errorAdapter.send(
          makeAdapterRequest({
            requestURL: '/fail',
            signal: hasSignal ? new AbortController().signal : undefined,
          }),
        );
        expect(response.status).toBe(418);
        expect(seen).toHaveLength(1);
        expect(seen[0]).toBe(reason);
      }
    },
  );

  test('awaitAbortable settles when rejection inspection traps throw', async () => {
    const hostile = new Proxy(Object.create(null) as object, {
      get: () => {
        throw new Error('get trap');
      },
      getPrototypeOf: () => {
        throw new Error('prototype trap');
      },
    });

    adapter.routes.get('/fail-proxy', () => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      return Promise.reject(hostile);
    });

    const controller = new AbortController();
    const response = await adapter.send(
      makeAdapterRequest({
        requestURL: '/fail-proxy',
        signal: controller.signal,
      }),
    );

    expect(response.status).toBe(500);
  });

  test('repeated cookie headers are materialized with cookie delimiters', async () => {
    let seenCookies: Record<string, string> | undefined;

    adapter.routes.get('/cookies', (req) => {
      seenCookies = req.cookies;
      return { status: 200 };
    });

    const res = await adapter.send(
      makeAdapterRequest({
        requestURL: '/cookies',
        headers: {
          cookie: ['session=abc123', 'theme=dark'],
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(seenCookies).toEqual({
      session: 'abc123',
      theme: 'dark',
    });
  });
});

describe('MockAdapter streamError', () => {
  let adapter: MockAdapter;

  beforeEach(() => {
    adapter = new MockAdapter();
  });

  test('emits isStreamError with the real status and a null body', async () => {
    adapter.routes.get('/truncated', () => ({
      status: 200,
      body: { hello: 'world' },
      streamError: true,
    }));

    const res = await adapter.send(
      makeAdapterRequest({ requestURL: '/truncated' }),
    );

    expect(res.status).toBe(200);
    expect(res.isStreamError).toBe(true);
    expect(res.streamErrorCode).toBe('stream_response_error');
    // The handler's body is discarded — a real post-header failure loses it.
    expect(res.body).toBeNull();
    expect(res.errorCause).toBeInstanceOf(Error);
  });

  test('keeps the content-type the server would have sent', async () => {
    adapter.routes.get('/truncated', () => ({
      status: 200,
      body: { hello: 'world' },
      streamError: true,
    }));

    const res = await adapter.send(
      makeAdapterRequest({ requestURL: '/truncated' }),
    );

    // The failure strikes after headers arrived, so a real response would have
    // carried Content-Type. Inferring it from the discarded body would drop it.
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.body).toBeNull();
  });

  test('honors an explicit contentType on a stream error', async () => {
    adapter.routes.get('/truncated', () => ({
      status: 200,
      body: 'plain text',
      contentType: 'text',
      streamError: true,
    }));

    const res = await adapter.send(
      makeAdapterRequest({ requestURL: '/truncated' }),
    );

    expect(res.headers['content-type']).toBe('text/plain');
  });

  test('sets no content-type when there was no body to begin with', async () => {
    adapter.routes.get('/truncated', () => ({
      status: 204,
      streamError: true,
    }));

    const res = await adapter.send(
      makeAdapterRequest({ requestURL: '/truncated' }),
    );

    // A 204 never carries a body, so there is no header to preserve.
    expect(res.headers['content-type']).toBeUndefined();
  });

  test('accepts an explicit stream error code', async () => {
    adapter.routes.get('/truncated', () => ({
      status: 200,
      streamError: 'stream_write_error',
    }));

    const res = await adapter.send(
      makeAdapterRequest({ requestURL: '/truncated' }),
    );

    expect(res.streamErrorCode).toBe('stream_write_error');
  });

  test('streamError: false behaves like an ordinary response', async () => {
    adapter.routes.get('/fine', () => ({
      status: 200,
      body: { hello: 'world' },
      streamError: false,
    }));

    const res = await adapter.send(makeAdapterRequest({ requestURL: '/fine' }));

    expect(res.isStreamError).toBeUndefined();
    expect(res.body).not.toBeNull();
  });

  test('reports no terminal download progress for a stream error', async () => {
    adapter.routes.get('/truncated', () => ({
      status: 200,
      body: { hello: 'world' },
      streamError: true,
    }));

    const uploadEvents: Array<{ progress: number }> = [];
    const downloadEvents: Array<{ progress: number }> = [];

    await adapter.send(
      makeAdapterRequest({
        requestURL: '/truncated',
        onUploadProgress: (e) => uploadEvents.push(e),
        onDownloadProgress: (e) => downloadEvents.push(e),
      }),
    );

    // Real adapters fail the body read before emitting terminal download
    // progress, so a `progress: 1` here would report a completed download for a
    // body that never arrived.
    expect(uploadEvents.at(-1)?.progress).toBe(1);
    expect(downloadEvents).toEqual([]);
  });

  test('preserves headers and a non-2xx status', async () => {
    adapter.routes.get('/truncated', () => ({
      status: 503,
      headers: { 'x-trace': 'abc123' },
      streamError: true,
    }));

    const res = await adapter.send(
      makeAdapterRequest({ requestURL: '/truncated' }),
    );

    expect(res.status).toBe(503);
    expect(res.headers['x-trace']).toBe('abc123');
    expect(res.isStreamError).toBe(true);
  });

  test('HTTPClient surfaces it as a terminal, non-retried failure', async () => {
    let attempts = 0;

    adapter.routes.get('/truncated', () => {
      attempts++;
      return { status: 200, streamError: true };
    });

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 3, delayMS: 1 },
    });

    const res = await client.get('/truncated').send();

    expect(attempts).toBe(1);
    expect(res.isStreamError).toBe(true);
    expect(res.status).toBe(200);
    expect(res.isFailed).toBe(true);
  });
});

describe('non-idempotent retry safety', () => {
  const policy = {
    strategy: 'fixed' as const,
    maxRetryAttempts: 3,
    delayMS: 1,
  };

  function countingAdapter(status: number) {
    const adapter = new MockAdapter();
    const state = { attempts: 0 };

    const handler = () => {
      state.attempts++;
      return { status };
    };

    adapter.routes.post('/thing', handler);
    adapter.routes.patch('/thing', handler);
    adapter.routes.put('/thing', handler);
    adapter.routes.delete('/thing', handler);
    adapter.routes.get('/thing', handler);

    return { adapter, state };
  }

  test('does not retry POST on a retryable status by default', async () => {
    const { adapter, state } = countingAdapter(500);
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    // A 500 means the handler ran and may have committed — the strongest
    // possible evidence that replay is unsafe.
    const res = await client.post('/thing').send();

    expect(state.attempts).toBe(1);
    expect(res.status).toBe(500);
  });

  test('does not retry PATCH by default', async () => {
    const { adapter, state } = countingAdapter(503);
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    await client.patch('/thing').send();

    expect(state.attempts).toBe(1);
  });

  test('still retries idempotent methods', async () => {
    for (const method of ['get', 'put', 'delete'] as const) {
      const { adapter, state } = countingAdapter(503);
      const client = new HTTPClient({
        adapter,
        baseURL: 'http://api.test',
        retryPolicy: policy,
      });

      await client[method]('/thing').send();

      // PUT and DELETE mutate but are idempotent, so replay is safe.
      expect(state.attempts).toBe(4);
    }
  });

  test('retries POST when the client opts in', async () => {
    const { adapter, state } = countingAdapter(503);
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
      retryNonIdempotentMethods: true,
    });

    await client.post('/thing').send();

    expect(state.attempts).toBe(4);
  });

  test('per-request opt-in overrides the client config', async () => {
    const { adapter, state } = countingAdapter(503);
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    await client.post('/thing').retryNonIdempotentMethods(true).send();

    expect(state.attempts).toBe(4);
  });

  test('per-request opt-out overrides an opted-in client', async () => {
    const { adapter, state } = countingAdapter(503);
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
      retryNonIdempotentMethods: true,
    });

    await client.post('/thing').retryNonIdempotentMethods(false).send();

    expect(state.attempts).toBe(1);
  });
});

describe('non-idempotent retry on transport failures', () => {
  const policy = {
    strategy: 'fixed' as const,
    maxRetryAttempts: 2,
    delayMS: 1,
  };

  /** Resolves a transport failure, optionally proving nothing was sent. */
  class TransportFailureAdapter implements HTTPAdapter {
    public attempts = 0;

    constructor(private readonly wasDefinitelyNotSent?: boolean) {}

    public getType(): AdapterType {
      return 'mock';
    }

    public send(_request: AdapterRequest): Promise<AdapterResponse> {
      this.attempts++;

      return Promise.resolve({
        status: 0,
        isTransportError: true,
        ...(this.wasDefinitelyNotSent !== undefined
          ? { wasDefinitelyNotSent: this.wasDefinitelyNotSent }
          : {}),
        headers: {},
        body: null,
        errorCause: new Error('connection refused'),
      });
    }
  }

  test('retries POST when the adapter proves nothing was sent', async () => {
    const adapter = new TransportFailureAdapter(true);
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    await client.post('/thing').send();

    // wasDefinitelyNotSent is positive evidence no request bytes left the
    // process, so replay cannot double-apply.
    expect(adapter.attempts).toBe(3);
  });

  test('does not treat a bare status 0 response as a transport outcome', async () => {
    class StatusZeroAdapter implements HTTPAdapter {
      public attempts = 0;

      public getType(): AdapterType {
        return 'mock';
      }

      public send(_request: AdapterRequest): Promise<AdapterResponse> {
        this.attempts++;

        return Promise.resolve({
          status: 0,
          wasDefinitelyNotSent: true,
          headers: {},
          body: null,
        });
      }
    }

    const adapter = new StatusZeroAdapter();
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    await client.post('/thing').send();

    expect(adapter.attempts).toBe(1);
  });

  test('an isRetryable hint alone does not unlock a POST retry', async () => {
    class HintOnlyAdapter implements HTTPAdapter {
      public attempts = 0;

      public getType(): AdapterType {
        return 'mock';
      }

      public send(_request: AdapterRequest): Promise<AdapterResponse> {
        this.attempts++;

        // A custom adapter may set isRetryable: true to mean "transient, worth
        // another go" without knowing whether bytes were sent. That is a hint,
        // not proof, and must not authorize replaying a write.
        return Promise.resolve({
          status: 0,
          isTransportError: true,
          isRetryable: true,
          headers: {},
          body: null,
        });
      }
    }

    const adapter = new HintOnlyAdapter();
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    await client.post('/thing').send();

    expect(adapter.attempts).toBe(1);
  });

  test('does not retry POST when the adapter cannot tell', async () => {
    const adapter = new TransportFailureAdapter();
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    await client.post('/thing').send();

    // Absence of evidence is not evidence of absence.
    expect(adapter.attempts).toBe(1);
  });

  test('a real response is never unlocked by isRetryable: true', async () => {
    class MisreportingAdapter implements HTTPAdapter {
      public attempts = 0;

      public getType(): AdapterType {
        return 'mock';
      }

      public send(_request: AdapterRequest): Promise<AdapterResponse> {
        this.attempts++;

        // A 500 with isRetryable: true. The flag says "safe as far as I know",
        // which is only evidence of non-delivery when nothing came back — here
        // the server answered, so the handler ran.
        return Promise.resolve({
          status: 500,
          isRetryable: true,
          headers: {},
          body: null,
        });
      }
    }

    const adapter = new MisreportingAdapter();
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    await client.post('/thing').send();

    expect(adapter.attempts).toBe(1);
  });

  test('retries GET regardless of what the adapter reports', async () => {
    const adapter = new TransportFailureAdapter();
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    await client.get('/thing').send();

    expect(adapter.attempts).toBe(3);
  });
});

describe('non-idempotent gate across redirect hops', () => {
  const policy = {
    strategy: 'fixed' as const,
    maxRetryAttempts: 2,
    delayMS: 1,
  };

  test('a 303 rewrites POST to GET, and that hop is retried', async () => {
    const adapter = new MockAdapter();
    let targetAttempts = 0;

    adapter.routes.post('/start', () => ({
      status: 303,
      headers: { location: 'http://api.test/target' },
    }));

    adapter.routes.get('/target', () => {
      targetAttempts++;
      return { status: 503 };
    });

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
      followRedirects: true,
    });

    await client.post('/start').send();

    // The gate reads the method of the attempt actually being sent, so once a
    // 303 has rewritten it to GET the hop is ordinary idempotent traffic.
    expect(targetAttempts).toBe(3);
  });

  test('a 307 preserves POST, and that hop is not retried', async () => {
    const adapter = new MockAdapter();
    let targetAttempts = 0;

    adapter.routes.post('/start', () => ({
      status: 307,
      headers: { location: 'http://api.test/target' },
    }));

    adapter.routes.post('/target', () => {
      targetAttempts++;
      return { status: 503 };
    });

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
      followRedirects: true,
    });

    await client.post('/start').send();

    // 307 keeps the method and body, so the protection has to survive the hop.
    expect(targetAttempts).toBe(1);
  });
});

describe('MockAdapter transportError', () => {
  const policy = {
    strategy: 'fixed' as const,
    maxRetryAttempts: 2,
    delayMS: 1,
  };

  function makeClient(adapter: MockAdapter) {
    return new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });
  }

  test('delivers no response at all', async () => {
    const adapter = new MockAdapter();

    adapter.routes.get('/down', () => ({
      status: 200,
      body: { never: 'delivered' },
      headers: { 'x-trace': 'abc' },
      cookies: { session: 'nope' },
      transportError: true,
    }));

    const downloadEvents: Array<{ progress: number }> = [];

    const res = await adapter.send(
      makeAdapterRequest({
        requestURL: '/down',
        onDownloadProgress: (e) => downloadEvents.push(e),
      }),
    );

    expect(res.status).toBe(0);
    expect(res.isTransportError).toBe(true);
    expect(res.body).toBeNull();
    expect(res.headers).toEqual({});
    expect(downloadEvents).toEqual([]);
    expect(res.errorCause).toBeInstanceOf(Error);
  });

  test('proof of non-delivery authorizes replaying a POST', async () => {
    const adapter = new MockAdapter();
    let attempts = 0;

    adapter.routes.post('/thing', () => {
      attempts++;
      return {
        status: 200,
        transportError: { wasDefinitelyNotSent: true },
      };
    });

    await makeClient(adapter).post('/thing').send();

    expect(attempts).toBe(3);
  });

  test('without that proof a POST is not replayed', async () => {
    const adapter = new MockAdapter();
    let attempts = 0;

    adapter.routes.post('/thing', () => {
      attempts++;
      return { status: 200, transportError: true };
    });

    await makeClient(adapter).post('/thing').send();

    expect(attempts).toBe(1);
  });

  test('an idempotent GET retries without any proof', async () => {
    const adapter = new MockAdapter();
    let attempts = 0;

    adapter.routes.get('/thing', () => {
      attempts++;
      return { status: 200, transportError: true };
    });

    await makeClient(adapter).get('/thing').send();

    expect(attempts).toBe(3);
  });

  test('isRetryable: false stops every method, and keeps a diagnostic status', async () => {
    const adapter = new MockAdapter();
    let attempts = 0;

    adapter.routes.get('/tls', () => {
      attempts++;
      return {
        status: 200,
        transportError: { status: 495, isRetryable: false },
      };
    });

    const res = await makeClient(adapter).get('/tls').send();

    expect(attempts).toBe(1);
    expect(res.status).toBe(495);
  });

  test('each transportError field is read once', async () => {
    const adapter = new MockAdapter();
    const reads = { status: 0, isRetryable: 0, wasDefinitelyNotSent: 0 };

    adapter.routes.get('/tls', () => ({
      status: 200,
      transportError: {
        // `495` to the first read, then a status no adapter may report.
        get status() {
          return reads.status++ === 0 ? 495 : 1000;
        },
        get isRetryable() {
          return reads.isRetryable++ === 0 ? false : undefined;
        },
        get wasDefinitelyNotSent() {
          return reads.wasDefinitelyNotSent++ === 0 ? true : undefined;
        },
      },
    }));

    const response = await adapter.send({
      requestURL: 'http://api.test/tls',
      method: 'GET',
      headers: {},
    });

    expect(response.status).toBe(495);
    expect(response.isRetryable).toBe(false);
    expect(response.wasDefinitelyNotSent).toBe(true);
    expect(reads).toEqual({
      status: 1,
      isRetryable: 1,
      wasDefinitelyNotSent: 1,
    });
  });

  test('a transportError field whose getter throws is refused as the route mistake', async () => {
    // Only `status` was read as the route's mistake: a throwing `isRetryable`,
    // `wasDefinitelyNotSent` or `message` escaped as a retryable adapter failure.
    for (const field of [
      'status',
      'isRetryable',
      'wasDefinitelyNotSent',
      'message',
    ]) {
      const adapter = new MockAdapter();
      const failure = new Error(`${field} getter failed`);
      const transportError = {};
      Object.defineProperty(transportError, field, {
        get() {
          throw failure;
        },
      });
      adapter.routes.get('/tls', () => ({ status: 200, transportError }));

      const outcome = await adapter
        .send({ requestURL: 'http://api.test/tls', method: 'GET', headers: {} })
        .then(
          () => undefined,
          (error: unknown) => error as Record<PropertyKey, unknown>,
        );

      expect(outcome?.cause).toBe(failure);
      expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    }
  });

  test('transportError options are read as the route answers, not after its delay', async () => {
    const adapter = new MockAdapter();
    const options = { wasDefinitelyNotSent: true };
    adapter.routes.get('/tls', () => ({
      status: 200,
      transportError: options,
      delay: 30,
    }));

    const sent = adapter.send({
      requestURL: 'http://api.test/tls',
      method: 'GET',
      headers: {},
    });
    // Changed once the route has answered, while the response is delayed.
    await new Promise((resolve) => setTimeout(resolve, 10));
    options.wasDefinitelyNotSent = false;
    const response = await sent;

    expect(response.isTransportError).toBe(true);
    expect(response.wasDefinitelyNotSent).toBe(true);
  });

  test('a protocol-relative URL driven directly is routed by its path, its host reported', async () => {
    const adapter = new MockAdapter();
    let seenHost: unknown;
    adapter.routes.get('/x', (req) => {
      seenHost = req.headers.host;
      return { status: 200, body: 'ok' };
    });

    const response = await adapter.send({
      requestURL: '//h.test/x',
      method: 'GET',
      headers: {},
    });

    expect(response.status).toBe(200);
    expect(seenHost).toBe('h.test');
  });

  test('a transportError flag or message of the wrong type is refused as the route mistake', async () => {
    // The client reads a flag that is not a boolean as unset, so `'false'` would retry
    // what the route said not to.
    for (const transportError of [
      { isRetryable: 'false' },
      { wasDefinitelyNotSent: 1 },
      { message: 42 },
    ]) {
      const adapter = new MockAdapter();
      adapter.routes.get('/tls', () => ({
        status: 200,
        transportError: transportError as never,
      }));

      const outcome = await adapter
        .send({ requestURL: 'http://api.test/tls', method: 'GET', headers: {} })
        .then(
          () => undefined,
          (error: unknown) => error as Record<PropertyKey, unknown>,
        );

      expect(outcome).toBeInstanceOf(Error);
      expect(outcome?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    }
  });
});

describe('retrySuppressedReason', () => {
  const policy = {
    strategy: 'fixed' as const,
    maxRetryAttempts: 2,
    delayMS: 1,
  };

  test('names the method rule when a POST is blocked', async () => {
    const adapter = new MockAdapter();
    adapter.routes.post('/thing', () => ({ status: 503 }));

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    const reasons: Array<string | undefined> = [];

    await client
      .post('/thing')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    // Without this the caller sees only willRetry: false and has to guess.
    expect(reasons).toEqual(['non_idempotent_method']);
  });

  test('names the stream failure', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/thing', () => ({
      status: 503,
      streamError: true,
    }));

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    const reasons: Array<string | undefined> = [];

    await client
      .get('/thing')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    expect(reasons).toEqual(['stream_error']);
  });

  test('names an adapter veto', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/thing', () => ({
      status: 200,
      transportError: { isRetryable: false },
    }));

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    const reasons: Array<string | undefined> = [];

    await client
      .get('/thing')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    expect(reasons).toEqual(['adapter_veto']);
  });

  test('is absent when a retry actually happens', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/thing', () => ({ status: 503 }));

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    const reasons: Array<string | undefined> = [];

    await client
      .get('/thing')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    // Retried twice, then exhausted — nothing suppressed it at any point.
    expect(reasons).toEqual([undefined, undefined, undefined]);
  });

  test('is absent once the policy has no attempts left', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/thing', () => ({
      status: 503,
      streamError: true,
    }));

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
    });

    const reasons: Array<string | undefined> = [];

    // Burn the single retry on a plain 503 first, so the stream failure lands
    // on an attempt where no retry was available to suppress.
    let call = 0;
    adapter.routes.clear();
    adapter.routes.get('/thing', () => {
      call++;
      return call === 1 ? { status: 503 } : { status: 503, streamError: true };
    });

    await client
      .get('/thing')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    // First attempt retried, so nothing suppressed. Second had the budget
    // already spent — naming a cause would misdescribe why it stopped.
    expect(reasons).toEqual([undefined, undefined]);
  });

  test('is reported after a redirect hop that spent no retry budget', async () => {
    const adapter = new MockAdapter();
    let targetAttempts = 0;

    adapter.routes.post('/start', () => ({
      status: 307,
      headers: { location: 'http://api.test/target' },
    }));

    adapter.routes.post('/target', () => {
      targetAttempts++;
      return { status: 503 };
    });

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
      followRedirects: true,
    });

    const reasons: Array<string | undefined> = [];

    await client
      .post('/start')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    // The redirect hop advanced the attempt counter without calling
    // shouldRetry, so the retry budget is untouched — a retry really was
    // available on the second hop, and the method rule is what blocked it.
    expect(targetAttempts).toBe(1);
    expect(reasons.at(-1)).toBe('non_idempotent_method');
  });

  test('is absent when the status was never retryable', async () => {
    const adapter = new MockAdapter();
    adapter.routes.post('/thing', () => ({ status: 404 }));

    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      retryPolicy: policy,
    });

    const reasons: Array<string | undefined> = [];

    await client
      .post('/thing')
      .onAttemptEnd((e) => reasons.push(e.retrySuppressedReason))
      .send();

    // A 404 is not retryable for any method, so nothing was suppressed.
    expect(reasons).toEqual([undefined]);
  });
});

describe('MockAdapter - a handler returning a hostile rejected promise', () => {
  test.each(
    hostileRejections.flatMap(([label, make]) => [
      [`${label}, no signal`, make, false] as const,
      [`${label}, with a signal`, make, true] as const,
    ]),
  )(
    'one with %s fails the request instead of hanging',
    async (_label, make, hasSignal) => {
      const adapter = new MockAdapter();
      adapter.routes.get('/hostile', () => make(new Error('handler rejected')));

      const response = await Promise.race([
        adapter.send(
          makeAdapterRequest({
            requestURL: '/hostile',
            ...(hasSignal ? { signal: new AbortController().signal } : {}),
          }),
        ),
        new Promise<'hung'>((resolve) => {
          setTimeout(() => {
            resolve('hung');
          }, 200);
        }),
      ]);

      expect(response).not.toBe('hung');
      expect((response as { status: number }).status).toBe(500);
    },
  );
});

for (const source of ['handler', 'error handler'] as const) {
  for (const hasSignal of [false, true]) {
    test(`a ${source} response is not re-adopted with signal=${String(hasSignal)}`, async () => {
      let reads = 0;
      const response = {
        status: 200,
        body: { ok: true },
        get then(): undefined {
          if (++reads > 1) {
            throw new Error('mock response adopted twice');
          }
          return undefined;
        },
      };
      const adapter = new MockAdapter(
        source === 'error handler'
          ? { onHandlerError: () => response }
          : undefined,
      );
      adapter.routes.get('/single-adoption', () => {
        if (source === 'error handler') {
          throw new Error('route failed');
        }
        return response;
      });
      const result = await adapter.send({
        requestURL: 'http://mock.test/single-adoption',
        method: 'GET',
        headers: {},
        signal: hasSignal ? new AbortController().signal : undefined,
      });
      expect(result.status).toBe(200);
      expect(reads).toBe(1);
    });
  }
}

for (const source of ['handler', 'error handler'] as const) {
  for (const isDelayed of [false, true]) {
    test(`observes rejection after synchronous abort in ${source}, delayed=${String(isDelayed)}`, async () => {
      // A subprocess detects unhandled rejections without relying on the test
      // runner's own rejection listeners or attaching a competing observer.
      const script = `
        import { MockAdapter } from ${JSON.stringify(`${import.meta.dir}/mock-adapter.ts`)};
        const watchdog = setTimeout(() => process.exit(42), 1000);
        const unhandled = [];
        process.on('unhandledRejection', (reason) => unhandled.push(String(reason)));
        const controller = new AbortController();
        let errorCalls = 0;
        const abortAndReject = () => {
          controller.abort();
          return ${isDelayed ? "new Promise((_, reject) => setTimeout(() => reject(new Error('abandoned failure')), 0))" : "Promise.reject(new Error('abandoned failure'))"};
        };
        const adapter = new MockAdapter({
          onHandlerError() {
            errorCalls++;
            return ${source === 'error handler' ? 'abortAndReject()' : '{ status: 500 }'};
          },
        });
        adapter.routes.get('/abort', () => {
          ${source === 'error handler' ? "throw new Error('route failure');" : 'return abortAndReject();'}
        });
        let outcome;
        try {
          await adapter.send({ requestURL: '/abort', method: 'GET', headers: {}, signal: controller.signal });
          outcome = 'resolved';
        } catch (error) {
          outcome = error.name;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        clearTimeout(watchdog);
        process.stdout.write(JSON.stringify({ outcome, errorCalls, unhandled }));
      `;
      const child = Bun.spawn([process.execPath, '--eval', script], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      expect(JSON.parse(stdout)).toEqual({
        outcome: 'AbortError',
        errorCalls: source === 'error handler' ? 1 : 0,
        unhandled: [],
      });
    });
  }
}

describe('MockAdapter - route body bytes', () => {
  test('a route body past the end of a shrunk resizable buffer fails rather than being delivered empty', async () => {
    const buffer = new ArrayBuffer(8, { maxByteLength: 16 });
    const body = new Uint8Array(buffer, 4, 4);
    buffer.resize(2);
    const adapter = new MockAdapter();
    adapter.routes.get('/bytes', () => ({ status: 200, body }));

    const failure = await adapter
      .send(makeAdapterRequest({ requestURL: '/bytes' }))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(Error);
  });

  test('a route body over a growable SharedArrayBuffer that grows after it is measured is copied at the size that passed maxResponseBytes', async () => {
    // The TypeScript lib in use does not declare growable shared buffers.
    const GrowableSharedArrayBuffer = SharedArrayBuffer as unknown as new (
      length: number,
      options: { maxByteLength: number },
    ) => SharedArrayBuffer & { grow(length: number): void };
    const buffer = new GrowableSharedArrayBuffer(4, { maxByteLength: 8 });
    const body = new Uint8Array(buffer);
    body.set([1, 2, 3, 4]);
    const adapter = new MockAdapter();
    adapter.routes.get('/bytes', () => ({ status: 200, body }));
    // Grown just after it is measured, as another thread could grow it.
    const original = binaryView.readBinaryByteLength;
    const measure = spyOn(binaryView, 'readBinaryByteLength');
    measure.mockImplementation((value: object) => {
      const byteLength = original(value);
      if (value === body && buffer.byteLength === 4) {
        buffer.grow(8);
        new Uint8Array(buffer).fill(9, 4);
      }
      return byteLength;
    });
    let response;
    try {
      response = await adapter.send(
        makeAdapterRequest({ requestURL: '/bytes', maxResponseBytes: 4 }),
      );
    } finally {
      measure.mockRestore();
    }

    expect(buffer.byteLength).toBe(8);
    expect(response.isStreamError).toBeUndefined();
    expect(Array.from(response.body as Uint8Array)).toEqual([1, 2, 3, 4]);
  });
});

test.each([
  ['a string', 'x'.repeat(1000)],
  ['a JSON value', { text: 'x'.repeat(1000) }],
])(
  'a route body of %s past maxResponseBytes is refused without being encoded',
  async (_kind, body) => {
    const adapter = new MockAdapter();
    adapter.routes.get('/big', () => ({ status: 200, body }));
    const encode = spyOn(TextEncoder.prototype, 'encode');
    let response;
    let encoded: number;
    try {
      response = await adapter.send(
        makeAdapterRequest({ requestURL: '/big', maxResponseBytes: 10 }),
      );
      encoded = encode.mock.calls.filter(
        ([text]) => typeof text === 'string' && text.length >= 1000,
      ).length;
    } finally {
      encode.mockRestore();
    }

    expect(response.streamErrorCode).toBe('response_too_large');
    expect(encoded).toBe(0);
  },
);

describe('MockAdapter - route body bytes from another realm', () => {
  test("a route body of bytes from another realm is sent as this realm's Uint8Array", async () => {
    const adapter = new MockAdapter();
    const foreignBytes = vm.runInNewContext(
      'new Uint8Array([1, 2, 3, 255])',
    ) as Uint8Array;
    const foreignBuffer = vm.runInNewContext(
      'new Uint8Array([4, 5]).buffer',
    ) as ArrayBuffer;
    expect(foreignBytes instanceof Uint8Array).toBe(false);
    expect(foreignBuffer instanceof ArrayBuffer).toBe(false);

    adapter.routes.get('/bytes', () => ({ status: 200, body: foreignBytes }));
    adapter.routes.get('/buffer', () => ({ status: 200, body: foreignBuffer }));

    const bytesResponse = await adapter.send(
      makeAdapterRequest({ requestURL: '/bytes' }),
    );
    expect(bytesResponse.body).toBeInstanceOf(Uint8Array);
    expect(Array.from(bytesResponse.body as Uint8Array)).toEqual([
      1, 2, 3, 255,
    ]);
    expect(bytesResponse.headers['content-type']).toBeUndefined();

    const bufferResponse = await adapter.send(
      makeAdapterRequest({ requestURL: '/buffer' }),
    );
    expect(bufferResponse.body).toBeInstanceOf(Uint8Array);
    expect(Array.from(bufferResponse.body as Uint8Array)).toEqual([4, 5]);
    expect(bufferResponse.headers['content-type']).toBeUndefined();
  });

  test("a HEAD route's bytes from another realm are not typed as JSON", async () => {
    const adapter = new MockAdapter();
    const foreignBytes = vm.runInNewContext(
      'new Uint8Array([1])',
    ) as Uint8Array;
    adapter.routes.head('/bytes', () => ({ status: 200, body: foreignBytes }));

    const response = await adapter.send(
      makeAdapterRequest({ requestURL: '/bytes', method: 'HEAD' }),
    );

    expect(response.body).toBeNull();
    expect(response.headers['content-type']).toBeUndefined();
  });

  test('a typed array other than a Uint8Array is still refused, from any realm', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/int16', () => ({
      status: 200,
      body: vm.runInNewContext('new Int16Array(2)') as unknown,
    }));

    const rejection = await adapter
      .send(makeAdapterRequest({ requestURL: '/int16' }))
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect((rejection as Error).message).toMatch(
      /Unsupported mock response body type/,
    );
  });
});

test('a route body that is a Proxy over an ArrayBuffer or a Uint8Array is refused as unsupported, and not retried', async () => {
  const proxiedView = new Proxy(new Uint8Array([4, 5, 6]), {});
  const adapter = new MockAdapter();
  adapter.routes.get('/buffer', () => ({
    status: 200,
    body: new Proxy(new Uint8Array([1, 2, 3]).buffer, {}),
  }));
  adapter.routes.get('/view', () => ({
    status: 200,
    body: proxiedView,
  }));

  const rejection = await adapter
    .send(makeAdapterRequest({ requestURL: '/buffer' }))
    .then(
      () => undefined,
      (error: unknown) => error,
    );

  expect((rejection as Error).message).toMatch(
    /Unsupported mock response body type/,
  );
  // The route's mistake: not retried.
  expect(
    (rejection as Record<string, unknown>)[
      NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
    ],
  ).toBe(true);

  const viewRejection = await adapter
    .send(makeAdapterRequest({ requestURL: '/view' }))
    .then(
      () => undefined,
      (error: unknown) => error,
    );

  expect((viewRejection as Error).message).toMatch(
    /Unsupported mock response body type/,
  );
  expect(
    (viewRejection as Record<string, unknown>)[
      NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG
    ],
  ).toBe(true);

  // Through the client, under its default limit: the route's mistake, not a body too large.
  const builder = new HTTPClient({ adapter, baseURL: 'http://x.test' }).get(
    '/view',
  );
  const response = await builder.send();

  expect(response.isFailed).toBe(true);
  expect(builder.error?.code).toBe('adapter_error');
});

test('a body the mock refuses is not labeled JSON on a HEAD route or under a simulated stream error', async () => {
  const adapter = new MockAdapter();
  const proxiedBuffer = () => new Proxy(new Uint8Array([1, 2]).buffer, {});
  adapter.routes.head('/buffer', () => ({
    status: 200,
    body: proxiedBuffer(),
  }));
  adapter.routes.get('/cut', () => ({
    status: 200,
    body: proxiedBuffer(),
    streamError: true,
  }));
  adapter.routes.head('/json', () => ({ status: 200, body: { a: 1 } }));

  const head = await adapter.send(
    makeAdapterRequest({ requestURL: '/buffer', method: 'HEAD' }),
  );
  expect(head.headers['content-type']).toBeUndefined();

  const cut = await adapter.send(makeAdapterRequest({ requestURL: '/cut' }));
  expect(cut.isStreamError).toBe(true);
  expect(cut.headers['content-type']).toBeUndefined();

  // A JSON body is still labeled on a HEAD route.
  const json = await adapter.send(
    makeAdapterRequest({ requestURL: '/json', method: 'HEAD' }),
  );
  expect(json.headers['content-type']).toBe('application/json');
});

describe('MockAdapter - invalid route status and delayed abort', () => {
  test('a CONNECT is refused as non-retryable, a route or none', async () => {
    const adapter = new MockAdapter();
    adapter.routes.on('CONNECT', '/x', () => ({ status: 200 }));
    const progress: unknown[] = [];

    const rejection = await adapter
      .send(
        makeAdapterRequest({
          requestURL: '/x',
          method: 'CONNECT',
          onUploadProgress: (event) => progress.push(event),
        }),
      )
      .then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

    expect(rejection).toBeInstanceOf(TypeError);
    expect(rejection?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(progress).toEqual([]);
  });

  test.each([
    ['transportError', 0],
    ['transportError', ''],
    ['transportError', []],
    ['cookies', 0],
    ['cookies', ''],
    ['cookies', false],
    ['contentType', 'jsn'],
  ])('a route %s of %j is refused, not ignored', async (field, value) => {
    const adapter = new MockAdapter();
    adapter.routes.get('/x', () => ({
      status: 200,
      body: { ok: true },
      [field]: value,
    }));

    const rejection = await adapter
      .send(makeAdapterRequest({ requestURL: '/x' }))
      .then(
        () => undefined,
        (error: unknown) => error as Record<PropertyKey, unknown>,
      );

    expect(rejection).toBeInstanceOf(Error);
    expect(rejection?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
  });

  test.each([
    ['transportError', false],
    ['transportError', null],
    ['cookies', null],
    ['contentType', null],
  ])('a route %s of %j reads as none', async (field, isNone) => {
    const adapter = new MockAdapter();
    adapter.routes.get('/x', () => ({
      status: 200,
      body: { ok: true },
      [field]: isNone,
    }));

    const response = await adapter.send(
      makeAdapterRequest({ requestURL: '/x' }),
    );

    expect(response.status).toBe(200);
  });

  test('a route status that is not a number is described by its type, not echoed', async () => {
    const adapter = new MockAdapter();
    let didCallToString = false;
    adapter.routes.get('/string', () => ({
      status: '200 secret-token' as unknown as number,
    }));
    adapter.routes.get('/object', () => ({
      status: {
        toString: () => {
          didCallToString = true;
          return '200 secret-token';
        },
      } as unknown as number,
    }));

    for (const requestURL of ['/string', '/object']) {
      const rejection = await adapter
        .send(makeAdapterRequest({ requestURL }))
        .then(
          () => undefined,
          (error: unknown) => error as Error,
        );

      expect(rejection?.message).toMatch(
        /^MockAdapter route returned status (string|object); a response status is an integer from 100 to 999/,
      );
      expect(rejection?.message).not.toContain('secret-token');
    }
    expect(didCallToString).toBe(false);

    // A number is still printed.
    adapter.routes.get('/number', () => ({ status: 1000 }));
    const rejection = await adapter
      .send(makeAdapterRequest({ requestURL: '/number' }))
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(rejection?.message).toContain('returned status 1000;');

    // A null is named as null, as the client names it.
    adapter.routes.get('/null', () => ({
      status: null as unknown as number,
    }));
    adapter.routes.get('/transport-null', () => ({
      status: 200,
      transportError: { status: null as unknown as number },
    }));
    for (const [requestURL, expected] of [
      ['/null', 'returned status null;'],
      ['/transport-null', 'returned transportError status null;'],
    ] as const) {
      const nullRejection = await adapter
        .send(makeAdapterRequest({ requestURL }))
        .then(
          () => undefined,
          (error: unknown) => error as Error,
        );
      expect(nullRejection?.message).toContain(expected);
    }
  });

  test('an abort during the response delay rejects as every other abort does', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/slow', () => ({ status: 200, delay: 1000 }));
    adapter.routes.get('/fast', () => ({ status: 200 }));

    const duringDelay = new AbortController();
    setTimeout(() => duringDelay.abort(), 10);
    const delayRejection = await adapter
      .send(
        makeAdapterRequest({
          requestURL: '/slow',
          signal: duringDelay.signal,
        }),
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );

    // The same as an abort before the route runs.
    const beforeRoute = new AbortController();
    beforeRoute.abort();
    const earlyRejection = await adapter
      .send(
        makeAdapterRequest({
          requestURL: '/fast',
          signal: beforeRoute.signal,
        }),
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );

    expect(delayRejection?.name).toBe('AbortError');
    expect(Object.getPrototypeOf(delayRejection)).toBe(Error.prototype);
    expect(Object.getPrototypeOf(delayRejection)).toBe(
      Object.getPrototypeOf(earlyRejection),
    );
    expect(delayRejection?.message).toBe(earlyRejection?.message);
  });
});

describe('MockAdapter - request body bytes from another realm', () => {
  test('a request body of bytes from another realm reaches the route as bytes, decoded by its content type', async () => {
    const adapter = new MockAdapter();
    const received: unknown[] = [];
    adapter.routes.post('/upload', (request) => {
      received.push(request.body);
      return { status: 204 };
    });

    const foreign = () =>
      vm.runInNewContext('new Uint8Array([123, 34, 97, 34, 58, 49, 125])');

    await adapter.send(
      makeAdapterRequest({
        requestURL: '/upload',
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: foreign() as Uint8Array,
      }),
    );
    await adapter.send(
      makeAdapterRequest({
        requestURL: '/upload',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: foreign() as Uint8Array,
      }),
    );

    expect(Array.from(received[0] as Uint8Array)).toEqual([
      123, 34, 97, 34, 58, 49, 125,
    ]);
    expect(received[1]).toEqual({ a: 1 });
  });
});

describe('MockAdapter - request body bytes are taken once', () => {
  test('a body resized from the upload callback reaches the route as its content-length counts it', async () => {
    const buffer = new ArrayBuffer(2, { maxByteLength: 8 });
    // Length-tracking: it grows with its buffer.
    const body = new Uint8Array(buffer);
    body.set([1, 2]);
    const adapter = new MockAdapter();
    let routeBody: unknown;
    let contentLength: unknown;
    adapter.routes.post('/upload', (request) => {
      routeBody = request.body;
      contentLength = request.headers['content-length'];
      return { status: 204 };
    });
    const uploads: number[] = [];

    await adapter.send(
      makeAdapterRequest({
        requestURL: '/upload',
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body,
        onUploadProgress: ({ loaded }) => {
          uploads.push(loaded);
          buffer.resize(5);
        },
      }),
    );

    expect(body.length).toBe(5);
    expect(contentLength).toBe('2');
    expect(Array.from(routeBody as Uint8Array)).toEqual([1, 2]);
    expect(uploads).toEqual([0, 2]);
  });
});

describe("MockAdapter - a route's Location is text", () => {
  test('a Location naming non-ASCII characters is followed to the path it names, not read as UTF-8 bytes', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/start', () => ({
      status: 302,
      headers: { location: '/names/\u00c3\u00a9' },
    }));
    adapter.routes.get('/names/\u00c3\u00a9', () => ({
      status: 200,
      body: 'found',
    }));
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://api.test',
      followRedirects: true,
    });

    const response = await client.get('/start').send();

    expect(response.status).toBe(200);
    expect(response.redirectHistory).toEqual([
      'http://api.test/names/%C3%83%C2%A9',
    ]);
  });
});

describe('MockAdapter - headers observers see', () => {
  test.each([
    ['times out while the route runs', 'route'],
    ['is canceled during the response delay', 'delay'],
  ])(
    'a request that %s shows its error observer the headers the route received',
    async (_label, phase) => {
      const adapter = new MockAdapter();
      adapter.routes.post('/x', () =>
        phase === 'route'
          ? new Promise<never>(() => {})
          : { status: 204, delay: 5000 },
      );
      const client = new HTTPClient({
        adapter,
        baseURL: 'https://api.test',
        timeout: phase === 'route' ? 50 : 0,
      });
      const observed: Array<Record<string, string | string[]>> = [];
      client.addErrorObserver((_error, request) => {
        observed.push(request.headers);
      });

      const builder = client.post('/x').text('abc');
      if (phase === 'delay') {
        setTimeout(() => builder.cancel('stop'), 20);
      }
      const response = await builder.send();

      expect(phase === 'route' ? response.isTimeout : response.isCanceled).toBe(
        true,
      );
      expect(observed).toHaveLength(1);
      // The mock's own framing, which the client's record does not hold.
      expect(observed[0]['content-length']).toBe('3');
      expect(observed[0].host).toBe('api.test');
    },
  );

  test('a request canceled from the 0% upload callback, before the route runs, shows the client headers', async () => {
    const adapter = new MockAdapter();
    let routeCalls = 0;
    adapter.routes.post('/x', () => {
      routeCalls++;
      return { status: 204 };
    });
    const client = new HTTPClient({ adapter, baseURL: 'https://api.test' });
    const observed: Array<Record<string, string | string[]>> = [];
    client.addErrorObserver((_error, request) => {
      observed.push(request.headers);
    });

    const builder = client.post('/x').text('abc');
    builder.onUploadProgress(() => {
      builder.cancel('stop');
    });
    const response = await builder.send();

    expect(response.isCanceled).toBe(true);
    expect(observed).toHaveLength(1);
    expect(Object.hasOwn(observed[0], 'host')).toBe(false);
    expect(Object.hasOwn(observed[0], 'content-length')).toBe(false);
    expect(routeCalls).toBe(0);
  });

  test.each([['  '], [['', ' ']]])(
    'a Cookie that holds no cookie (%p) reaches neither the route nor the response observer',
    async (cookie) => {
      const adapter = new MockAdapter();
      let routeCookie: unknown = 'unset';
      adapter.routes.get('/x', (request) => {
        routeCookie = request.headers.cookie;
        return { status: 204 };
      });
      const client = new HTTPClient({ adapter, baseURL: 'https://api.test' });
      const observed: Array<Record<string, string | string[]>> = [];
      client.addResponseObserver((_response, request) => {
        observed.push(request.headers);
      });

      await client.get('/x').headers({ cookie }).send();

      expect(routeCookie).toBeUndefined();
      expect(observed).toHaveLength(1);
      expect(Object.hasOwn(observed[0], 'cookie')).toBe(false);
    },
  );

  test('effectiveRequestHeaders reports the headers exactly as the route received them', async () => {
    const adapter = new MockAdapter();
    let routeHeaders: Record<string, string | string[]> = {};
    adapter.routes.get('/x', (request) => {
      routeHeaders = { ...request.headers };
      return { status: 204 };
    });

    const response = await adapter.send(
      makeAdapterRequest({
        requestURL: '/x',
        headers: {
          'X-Tag': 'first',
          'x-tag': 'second',
          cookie: ['a=1', 'b=2'],
          accept: ['text/plain', 'application/json'],
        },
      }),
    );

    expect(routeHeaders['x-tag']).toBe('first, second');
    expect(routeHeaders.cookie).toBe('a=1; b=2');
    expect(response.effectiveRequestHeaders).toEqual(routeHeaders);

    // A whitespace-only cookie the route never receives is not reported either.
    const blank = await adapter.send(
      makeAdapterRequest({ requestURL: '/x', headers: { cookie: '  ' } }),
    );
    expect(routeHeaders.cookie).toBeUndefined();
    expect(blank.effectiveRequestHeaders?.cookie).toBeUndefined();
  });

  test("a response observer sees the content-length the route received, not the caller's", async () => {
    const adapter = new MockAdapter();
    let routeLength: unknown;
    adapter.routes.post('/upload', (request) => {
      routeLength = request.headers['content-length'];
      // A route changing what it was handed changes nothing that was sent.
      request.headers['x-route'] = 'changed';
      return { status: 204 };
    });
    const client = new HTTPClient({ adapter, baseURL: 'https://api.test' });
    const observed: Array<Record<string, string | string[]>> = [];
    client.addResponseObserver((_response, request) => {
      observed.push(request.headers);
    });

    const response = await client
      .post('/upload')
      .headers({ 'content-length': '200', 'content-type': 'text/plain' })
      .text('abc')
      .send();

    expect(response.status).toBe(204);
    expect(routeLength).toBe('3');
    expect(observed).toHaveLength(1);
    expect(observed[0]['content-length']).toBe('3');
    expect(observed[0]['x-route']).toBeUndefined();
  });
});

describe('MockAdapter - request body over a detached buffer', () => {
  test.each([['text/plain'], ['application/octet-stream']])(
    'a %s body whose buffer was transferred is sent as no bytes, as NodeAdapter and fetch send it',
    async (contentType) => {
      const buffer = new ArrayBuffer(4);
      const body = new Uint8Array(buffer);
      structuredClone(buffer, { transfer: [buffer] });
      const adapter = new MockAdapter();
      let contentLength: unknown;
      let routeBody: unknown;
      adapter.routes.post('/upload', (request) => {
        contentLength = request.headers['content-length'];
        routeBody = request.body;
        return { status: 204 };
      });

      const response = await adapter.send(
        makeAdapterRequest({
          requestURL: '/upload',
          method: 'POST',
          headers: { 'content-type': contentType },
          body,
        }),
      );

      expect(response.status).toBe(204);
      expect(contentLength).toBe('0');
      expect(
        contentType === 'text/plain'
          ? routeBody
          : Array.from(routeBody as Uint8Array),
      ).toEqual(contentType === 'text/plain' ? '' : []);
    },
  );
});

describe('MockAdapter - route body bytes are copied', () => {
  test('a route body of bytes is delivered as a copy, so changing it leaves the fixture as it was', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const buffer = new Uint8Array([4, 5, 6]).buffer;
    const adapter = new MockAdapter();
    adapter.routes.get('/bytes', () => ({ status: 200, body: bytes }));
    adapter.routes.get('/buffer', () => ({ status: 200, body: buffer }));

    for (const [path, fixture] of [
      ['/bytes', bytes],
      ['/buffer', new Uint8Array(buffer)],
    ] as const) {
      const expected = Array.from(fixture);
      const first = await adapter.send(
        makeAdapterRequest({ requestURL: path }),
      );
      const delivered = first.body as Uint8Array;
      expect(delivered).not.toBe(fixture);
      delivered[0] = 99;

      expect(Array.from(fixture)).toEqual(expected);
      const second = await adapter.send(
        makeAdapterRequest({ requestURL: path }),
      );
      expect(Array.from(second.body as Uint8Array)).toEqual(expected);
    }
  });

  test('a route body changed while the response is delayed is delivered as the route answered it', async () => {
    const shared = { v: 1 };
    const adapter = new MockAdapter();
    adapter.routes.get('/delayed', () => {
      setTimeout(() => {
        shared.v = 2;
      }, 5);
      return { status: 200, body: shared, delay: 30 };
    });

    const response = await adapter.send(
      makeAdapterRequest({ requestURL: '/delayed' }),
    );

    expect(shared.v).toBe(2);
    expect(new TextDecoder().decode(response.body as Uint8Array)).toBe(
      '{"v":1}',
    );
  });
});

describe('MockAdapter - Cookie header trimming', () => {
  test('a cookie is trimmed of spaces and tabs only, as the jar trims it, so a jar value ending in 0xA0 arrives whole', async () => {
    // A UTF-8 `à` read as latin1: `Ã` and a 0xA0 byte, which `trim()` took as a no-break space.
    const value = 'caf\u00C3\u00A0';
    const jar = new CookieJar();
    jar.setCookie(makeCookie({ name: 'drink', value }));
    const adapter = new MockAdapter();
    let seen: Record<string, string> = {};
    adapter.routes.get('/menu', (req) => {
      seen = req.cookies;
      return { status: 200 };
    });

    await makeClient(adapter, 'http://mock.test', { cookieJar: jar })
      .get('/menu')
      .send();
    expect(seen).toEqual({ drink: value });

    await adapter.send(
      makeAdapterRequest({
        requestURL: '/menu',
        headers: { cookie: ` a = 1\t;\tb=${value}` },
      }),
    );
    expect(seen).toEqual({ a: '1', b: value });
  });
});

describe('MockAdapter - long path parameters', () => {
  test('a parameter up to 16 KiB matches its route, and one longer falls to the wildcard', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/u/:id', (req) => ({
      status: 200,
      body: { length: req.params.id.length },
    }));
    adapter.routes.get('/*', () => ({ status: 404, body: { wildcard: true } }));

    for (const length of [101, 2000, 16 * 1024]) {
      const response = await adapter.send(
        makeAdapterRequest({ requestURL: `/u/${'a'.repeat(length)}` }),
      );
      expect(response.status).toBe(200);
      expect(
        JSON.parse(new TextDecoder().decode(response.body as Uint8Array)),
      ).toEqual({
        length,
      });
    }

    const tooLong = await adapter.send(
      makeAdapterRequest({ requestURL: `/u/${'a'.repeat(16 * 1024 + 1)}` }),
    );
    expect(tooLong.status).toBe(404);
    expect(
      JSON.parse(new TextDecoder().decode(tooLong.body as Uint8Array)),
    ).toEqual({
      wildcard: true,
    });
  });
});

describe('MockAdapter - a path whose percent-encoding does not decode', () => {
  test('is answered 400, not routed to a parameter or wildcard route', async () => {
    const adapter = new MockAdapter();
    let routeRuns = 0;
    adapter.routes.get('/u/:id', () => {
      routeRuns++;
      return { status: 200 };
    });
    adapter.routes.get('/*', () => {
      routeRuns++;
      return { status: 404, body: { wildcard: true } };
    });

    for (const requestURL of ['/%E0%A4%A', '/u/%E0%A4%A', '/u/%ZZ']) {
      const response = await adapter.send(makeAdapterRequest({ requestURL }));
      expect(response.status).toBe(400);
      expect(
        JSON.parse(new TextDecoder().decode(response.body as Uint8Array)),
      ).toEqual({
        message: 'Bad Request',
      });
    }

    // A method with no routes at all is answered the same way.
    const post = await adapter.send(
      makeAdapterRequest({ requestURL: '/%E0%A4%A', method: 'POST' }),
    );
    expect(post.status).toBe(400);
    expect(routeRuns).toBe(0);

    // A well-formed escape is still routed.
    const encoded = await adapter.send(
      makeAdapterRequest({ requestURL: '/u/caf%C3%A9' }),
    );
    expect(encoded.status).toBe(200);
    expect(routeRuns).toBe(1);
  });

  test('through the client, the 400 is the answer', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/*', () => ({ status: 404 }));

    const response = await makeClient(adapter).get('/%E0%A4%A').send();

    expect(response.status).toBe(400);
  });
});

describe('MockAdapter - a HEAD route for a status that carries no body', () => {
  test.each([204, 205, 304])(
    'a %i HEAD answer is not labeled from the route body, as its GET is not',
    async (status) => {
      const adapter = new MockAdapter();
      const route = () => ({ status, body: { a: 1 } });
      adapter.routes.get('/x', route);
      adapter.routes.head('/x', route);

      const get = await adapter.send(makeAdapterRequest({ requestURL: '/x' }));
      const head = await adapter.send(
        makeAdapterRequest({ requestURL: '/x', method: 'HEAD' }),
      );

      expect(get.headers['content-type']).toBeUndefined();
      expect(head.headers['content-type']).toBeUndefined();
    },
  );

  test('a 200 HEAD answer is still labeled as its GET is', async () => {
    const adapter = new MockAdapter();
    const route = () => ({ status: 200, body: { a: 1 } });
    adapter.routes.get('/x', route);
    adapter.routes.head('/x', route);

    const get = await adapter.send(makeAdapterRequest({ requestURL: '/x' }));
    const head = await adapter.send(
      makeAdapterRequest({ requestURL: '/x', method: 'head' }),
    );

    expect(get.headers['content-type']).toBe('application/json');
    expect(head.headers['content-type']).toBe('application/json');
  });
});

describe('MockAdapter - a route handler that is no function', () => {
  test.each([
    ['undefined', undefined],
    ['a string', 'handler'],
    ['an object', { status: 200 }],
  ] as const)('%s is refused at registration', (_label, handler) => {
    const adapter = new MockAdapter();

    expect(() =>
      adapter.routes.get('/nf', handler as unknown as () => { status: 200 }),
    ).toThrow(/MockAdapter route handler for GET \/nf must be a function/);
    expect(() =>
      adapter.routes.on(
        'lock',
        '/nf',
        handler as unknown as () => { status: 200 },
      ),
    ).toThrow(/MockAdapter route handler for LOCK \/nf must be a function/);
  });

  test('a refused handler registers nothing', async () => {
    const adapter = new MockAdapter();
    expect(() =>
      adapter.routes.get('/nf', undefined as unknown as () => { status: 200 }),
    ).toThrow(TypeError);

    // The path is still free for a real handler.
    adapter.routes.get('/nf', () => ({ status: 204 }));
    const response = await adapter.send(
      makeAdapterRequest({ requestURL: '/nf' }),
    );
    expect(response.status).toBe(204);
  });
});

describe("MockAdapter - a route's header value that no response carries", () => {
  test.each([
    [
      'an object',
      { 'X-Bad': {} },
      "header 'x-bad'",
      'a string or finite number',
    ],
    [
      'NaN',
      { 'x-bad': Number.NaN },
      "header 'x-bad'",
      'a string or finite number',
    ],
    [
      'an object in a list',
      { 'x-bad': ['ok', {}] },
      "header 'x-bad'",
      'a string or finite number',
    ],
    [
      'a number as a set-cookie line',
      { 'Set-Cookie': [1] },
      "header 'set-cookie'",
      'a string',
    ],
    [
      'an object under a name that is a whole header line',
      { 'Authorization: Bearer abc123': {} },
      'a header name',
      'a string or finite number',
    ],
  ] as const)(
    '%s is refused as the route mistake, in the mock’s words',
    async (_label, headers, name, expected) => {
      const adapter = new MockAdapter();
      let runs = 0;
      adapter.routes.get('/h', () => {
        runs++;
        return {
          status: 200,
          headers: headers as unknown as Record<string, string>,
        };
      });

      const rejection = (await adapter
        .send(makeAdapterRequest({ requestURL: '/h' }))
        .then(
          () => undefined,
          (error: unknown) => error,
        )) as Error & Record<string, unknown>;

      expect(rejection.message).toBe(
        `MockAdapter route returned ${name} whose value is not ${expected}`,
      );
      expect(rejection[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
      expect(runs).toBe(1);
    },
  );

  test.each([
    [
      'a line break in a value',
      { 'x-report': 'a\r\nx-injected: 1' },
      "header 'x-report'",
    ],
    [
      'a line break in a set-cookie line',
      { 'set-cookie': ['a=1', 'b=2\nc=3'] },
      "header 'set-cookie'",
    ],
    ['a NUL in a value', { 'x-report': 'a\u0000b' }, "header 'x-report'"],
    ['a character past U+00FF', { 'x-report': '\u20AC' }, "header 'x-report'"],
  ] as const)(
    '%s is refused as the route mistake, as Node refuses to send it',
    async (_label, headers, name) => {
      const adapter = new MockAdapter();
      adapter.routes.get('/h', () => ({
        status: 200,
        headers: headers as unknown as Record<string, string>,
      }));

      const rejection = (await adapter
        .send(makeAdapterRequest({ requestURL: '/h' }))
        .then(
          () => undefined,
          (error: unknown) => error,
        )) as Error & Record<string, unknown>;

      expect(rejection.message).toBe(
        `MockAdapter route returned ${name} whose value holds a character no header can carry`,
      );
      expect(rejection[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    },
  );

  test('a tab, a space and a Latin-1 character are kept in a route header value', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/h', () => ({
      status: 200,
      headers: { 'x-report': 'a\tb c\u00E9' },
    }));

    const response = await adapter.send(
      makeAdapterRequest({ requestURL: '/h' }),
    );

    expect(response.headers['x-report']).toBe('a\tb c\u00E9');
  });

  test('a null or undefined value or item is no header, not a mistake', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/h', () => ({
      status: 200,
      headers: {
        'x-none': null,
        'x-gone': undefined,
        'x-some': ['a', null, 'b'],
        'content-length': 0,
        'set-cookie': ['a=1', null, undefined],
      },
    }));

    const response = await adapter.send(
      makeAdapterRequest({ requestURL: '/h' }),
    );

    expect(response.headers['x-none']).toBeUndefined();
    expect(response.headers['x-gone']).toBeUndefined();
    expect(response.headers['x-some']).toBe('a, b');
    expect(response.headers['content-length']).toBe('0');
    expect(response.headers['set-cookie']).toEqual(['a=1']);
  });
});

describe('MockAdapter - route answers it refuses or sets aside', () => {
  const retryPolicy = {
    strategy: 'fixed' as const,
    maxRetryAttempts: 2,
    delayMS: 1,
  };

  test("a route answer whose own keys cannot be read is refused once, as the route's mistake", async () => {
    const adapter = new MockAdapter();
    let runs = 0;
    adapter.routes.get('/keys', () => {
      runs++;
      return new Proxy(
        { status: 200 },
        {
          ownKeys() {
            // eslint-disable-next-line @typescript-eslint/only-throw-error -- a route's own throw, of any value
            throw 'keys unreadable';
          },
        },
      );
    });
    const client = new HTTPClient({
      adapter,
      baseURL: 'http://mock.test',
      retryPolicy,
    });

    const builder = client.get('/keys');
    const response = await builder.send();

    expect(response.isFailed).toBe(true);
    expect(builder.error?.code).toBe('adapter_error');
    expect(runs).toBe(1);
  });

  test("a route answer whose own keys throw the route's error refuses it on a carrier, leaving that error untagged", async () => {
    const adapter = new MockAdapter();
    const routeError = new Error('keys unreadable');
    adapter.routes.get(
      '/keys',
      () =>
        new Proxy(
          { status: 200 },
          {
            ownKeys() {
              throw routeError;
            },
          },
        ),
    );

    const rejection = await adapter
      .send(makeAdapterRequest({ requestURL: '/keys' }))
      .then(
        () => undefined,
        (error: unknown) => error as Record<string, unknown>,
      );

    expect(rejection?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    expect(rejection?.cause).toBe(routeError);
    expect(
      Object.hasOwn(routeError, NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG),
    ).toBe(false);
  });

  test.each([[[]], [[{ status: 200 }]]])(
    'a route that returns the array %p returned no MockResponse',
    async (answer) => {
      const adapter = new MockAdapter();
      adapter.routes.get('/list', () => answer as never);

      const rejection = await adapter
        .send(makeAdapterRequest({ requestURL: '/list' }))
        .then(
          () => undefined,
          (error: unknown) => error as Error & Record<string, unknown>,
        );

      expect(rejection).toBeInstanceOf(TypeError);
      expect(rejection?.message).toBe(
        'MockAdapter route for GET /list returned no MockResponse (got an array)',
      );
      expect(rejection?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
    },
  );

  test("a wait refusal raised by another MockAdapter the route called is the route's failure, for onHandlerError", async () => {
    const inner = new MockAdapter();
    inner.routes.get('/inner', () => ({ status: 200 }));
    // Read as not aborted, but refuses a listener: the inner adapter's wait refuses it.
    const unlistenable = {
      aborted: false,
      addEventListener() {
        throw new Error('no listeners');
      },
      removeEventListener() {},
    } as unknown as AbortSignal;
    const handled: unknown[] = [];
    const outer = new MockAdapter({
      onHandlerError: (_request, error) => {
        handled.push(error);
        return { status: 502 };
      },
    });
    outer.routes.get('/outer', async () => {
      await inner.send(
        makeAdapterRequest({ requestURL: '/inner', signal: unlistenable }),
      );
      return { status: 200 };
    });

    const response = await outer.send(
      makeAdapterRequest({ requestURL: '/outer' }),
    );

    expect(response.status).toBe(502);
    expect(handled).toHaveLength(1);
    expect((handled[0] as Error).message).toBe('no listeners');
  });

  test('an unknown streamError is refused after the delay, as a bad header is: a cancel during the delay is the cancel', async () => {
    const adapter = new MockAdapter();
    adapter.routes.get('/bogus', () => ({
      status: 200,
      delay: 60_000,
      streamError: 'bogus' as never,
    }));
    const controller = new AbortController();

    const outcome = adapter
      .send(
        makeAdapterRequest({ requestURL: '/bogus', signal: controller.signal }),
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    // On a timer, after every microtask the route's answer takes: a refusal made before
    // the delay would have rejected first.
    setTimeout(() => controller.abort(), 0);

    expect((await outcome)?.name).toBe('AbortError');
  });

  test.each([
    ['with no delay', { status: 200 }],
    ['beside a transportError', { status: 200, transportError: true }],
  ])('an unknown streamError is still refused, %s', async (_label, answer) => {
    const adapter = new MockAdapter();
    adapter.routes.get('/bogus', () => ({
      ...answer,
      streamError: 'bogus' as never,
    }));

    const rejection = await adapter
      .send(makeAdapterRequest({ requestURL: '/bogus' }))
      .then(
        () => undefined,
        (error: unknown) => error as Error & Record<string, unknown>,
      );

    expect(rejection?.message).toContain('unknown streamError');
    expect(rejection?.[NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG]).toBe(true);
  });

  test.each([
    ['GET', 204],
    ['GET', 205],
    ['GET', 304],
    ['HEAD', 200],
  ])(
    'a %s answered %d with streamError is delivered whole: it has no body to fail',
    async (method, status) => {
      const adapter = new MockAdapter();
      adapter.routes.on(method, '/none', () => ({
        status,
        headers: { 'x-a': '1' },
        streamError: true,
      }));
      const downloads: number[] = [];

      const response = await adapter.send(
        makeAdapterRequest({
          requestURL: '/none',
          method,
          onDownloadProgress: ({ progress }) => downloads.push(progress),
        }),
      );

      expect(response.status).toBe(status);
      expect(response.headers['x-a']).toBe('1');
      expect(response.body).toBeNull();
      expect(response.isStreamError).toBeUndefined();
      expect(response.streamErrorCode).toBeUndefined();
      expect(downloads).toEqual([1]);
    },
  );

  test.each([['application/octet-stream'], [undefined]])(
    "a route handed binary bytes (content-type %p) gets a copy, not the caller's buffer",
    async (contentType) => {
      const adapter = new MockAdapter();
      const seen: number[][] = [];
      adapter.routes.post('/bytes', (request) => {
        const bytes = request.body as Uint8Array;
        seen.push([...bytes]);
        bytes[0] = 9;
        return { status: 200 };
      });
      const callerBytes = new Uint8Array([1, 2, 3]);

      await adapter.send(
        makeAdapterRequest({
          requestURL: '/bytes',
          method: 'POST',
          headers:
            contentType === undefined ? {} : { 'content-type': contentType },
          body: callerBytes,
        }),
      );

      expect(seen).toEqual([[1, 2, 3]]);
      expect([...callerBytes]).toEqual([1, 2, 3]);
    },
  );
});

test.each([
  [
    'a number method',
    () =>
      new MockAdapter().routes.on(5 as never, '/x', () => ({ status: 200 })),
    'MockAdapter routes.on method must be a string (got number)',
  ],
  [
    'a null method',
    () =>
      new MockAdapter().routes.on(null as never, '/x', () => ({ status: 200 })),
    'MockAdapter routes.on method must be a string (got null)',
  ],
  [
    'an undefined path',
    () =>
      new MockAdapter().routes.get(undefined as never, () => ({ status: 200 })),
    'MockAdapter route path must be a string (got undefined)',
  ],
  [
    'a number path',
    () =>
      new MockAdapter().routes.on('GET', 5 as never, () => ({ status: 200 })),
    'MockAdapter route path must be a string (got number)',
  ],
] as const)(
  'a route registered with %s is refused with a TypeError naming it',
  (_label, register, message) => {
    expect(register).toThrow(new TypeError(message));
  },
);

test.each([
  ['a name that is not a token', { 'X Example': '1' }, 'a header name'],
  [
    'a value with a control character',
    { 'x-a': 'a\u0001b' },
    "the value of header 'x-a'",
  ],
  ['a value past U+00FF', { 'x-a': 'cafĀ' }, "the value of header 'x-a'"],
])(
  'MockAdapter refuses %s before the route runs, as a real transport refuses it',
  async (_label, headers, part) => {
    const adapter = new MockAdapter();
    let routed = 0;
    adapter.routes.get('/x', () => {
      routed++;
      return { status: 200 };
    });

    let refusal: unknown;
    try {
      await adapter.send({
        requestURL: 'http://api.test/x',
        method: 'GET',
        headers,
      });
    } catch (error) {
      refusal = error;
    }
    expect((refusal as Error).message).toBe(`MockAdapter refused ${part}`);
    expect(routed).toBe(0);
  },
);

test('MockAdapter does not refuse a caller Content-Length it replaces, as NodeAdapter drops it unsent', async () => {
  const adapter = new MockAdapter();
  const seen: unknown[] = [];
  adapter.routes.get('/x', (request) => {
    seen.push(request.headers['content-length']);
    return { status: 200 };
  });

  const response = await adapter.send({
    requestURL: 'http://api.test/x',
    method: 'GET',
    headers: { 'content-length': '5\u0001' },
  });

  expect(response.status).toBe(200);
  expect(seen).toHaveLength(1);
});

test.each([
  [
    'a text body Content-Length',
    'POST',
    'hello',
    { 'content-length': '\u2603' },
    "the value of header 'content-length'",
  ],
  [
    'a form body Content-Type',
    'POST',
    'form',
    { 'content-type': '\u2603' },
    "the value of header 'content-type'",
  ],
])(
  'MockAdapter refuses %s that NodeAdapter refuses, though the mock replaces it',
  async (_label, method, kind, headers, part) => {
    const adapter = new MockAdapter();
    let routed = 0;
    adapter.routes.post('/x', () => {
      routed++;
      return { status: 201 };
    });
    const body = kind === 'form' ? new FormData() : kind;
    let refusal: unknown;
    try {
      await adapter.send({
        requestURL: 'http://api.test/x',
        method,
        headers,
        body,
      });
    } catch (error) {
      refusal = error;
    }
    expect((refusal as Error).message).toBe(`MockAdapter refused ${part}`);
    expect(routed).toBe(0);
  },
);

describe('MockAdapter - routes changed by the upload callback', () => {
  test('the route that runs is the one registered once the 0% upload callback has run', async () => {
    const adapter = new MockAdapter();
    let removedRuns = 0;
    adapter.routes.get('/gone', () => {
      removedRuns++;
      return { status: 200 };
    });

    const cleared = await adapter.send(
      makeAdapterRequest({
        requestURL: '/gone',
        onUploadProgress: () => {
          adapter.routes.clear();
        },
      }),
    );
    expect(cleared.status).toBe(404);
    expect(removedRuns).toBe(0);

    const form = new FormData();
    form.append('upload', new File(['x'], 'r%22.txt'));
    let routedName: string | undefined;
    const added = await adapter.send(
      makeAdapterRequest({
        requestURL: '/late',
        method: 'POST',
        body: form,
        onUploadProgress: (event) => {
          if (event.progress === 0) {
            adapter.routes.post('/late', (req) => {
              routedName = (req.body as MockFormData).files.upload?.name;
              return { status: 201 };
            });
          }
        },
      }),
    );
    expect(added.status).toBe(201);
    expect(routedName).toBe('r".txt');
  });
});

describe('MockAdapter - a routed file type', () => {
  test("a routed file's type is the one the runtime's own readers of it see", async () => {
    const adapter = new MockAdapter();
    let routed: File | undefined;
    adapter.routes.post('/typed', (req) => {
      routed = (req.body as MockFormData).files.upload;
      return { status: 200 };
    });
    const form = new FormData();
    form.append('upload', new File(['x'], 'x.bin'));

    await adapter.send(
      makeAdapterRequest({ requestURL: '/typed', method: 'POST', body: form }),
    );

    const file = routed as File;
    expect(file.type).toBe(
      new Response(file).headers.get('content-type') ?? '',
    );
    // As the part was sent: a file with no type goes out as application/octet-stream.
    expect(file.type).toBe('application/octet-stream');
  });
});

describe('MockAdapter - a simulated transport failure', () => {
  test("reads none of the response's own fields, so a throwing body getter leaves it the retried network failure", async () => {
    const adapter = new MockAdapter();
    let runs = 0;
    adapter.routes.get('/flaky', () => {
      runs++;
      return runs === 1
        ? {
            status: 200,
            transportError: true,
            get body(): never {
              throw new Error('body unreadable');
            },
          }
        : { status: 200, body: 'ok' };
    });
    const client = new HTTPClient({
      adapter,
      retryPolicy: { strategy: 'fixed', maxRetryAttempts: 1, delayMS: 1 },
    });

    const response = await client.get('/flaky').send<string>();

    expect(runs).toBe(2);
    expect(response.status).toBe(200);
  });
});
