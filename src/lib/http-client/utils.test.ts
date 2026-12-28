import * as arrayCopy from '../internal/array-copy';
import { countedSparseHeaderValue } from './internal/sparse-header-test-utils';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import qs from 'qs';
import { CookieJar } from './cookie-jar';
import { HTTPClient } from './http-client';
import { MockAdapter } from './adapters/mock-adapter';
import {
  assertSupportedAdapterRuntimeAndConfig,
  isSlashlessWebURL,
  buildURL,
  decodeWireLocation,
  derivedRedirectFields,
  detectedRedirectTarget,
  extractFetchHeaders,
  firstNonEmptyValue,
  isAmbiguousSetCookieLine,
  locationHeader,
  resolveRedirectLocation,
  extractHostname,
  isAbsoluteWebURL,
  isBrowserEnvironment,
  matchesFilter,
  matchesFilterPhase,
  mergeHeaders,
  mergeObservedHeaders,
  normalizeAdapterResponseHeaders,
  parseContentType,
  resolveAbsoluteURL,
  resolveAbsoluteURLForRuntime,
  resolveBrowserRequestURL,
  scalarHeader,
  reportedRedirectTarget,
  serializeBody,
  stripCrossOriginURLCredentials,
  stripURLCredentials,
  locationText,
} from './utils';
import { materializeRequestHeaders } from './internal/header-utils';
import { MAX_PARAM_ENTRIES } from './internal/param-check';
import { matchesHostPattern } from './test-helpers/host-pattern';

const originalXMLHttpRequest = (globalThis as Record<string, unknown>)
  .XMLHttpRequest;
const originalWindow = (globalThis as Record<string, unknown>).window;
const originalDocument = (globalThis as Record<string, unknown>).document;
const originalLocation = (globalThis as Record<string, unknown>).location;
const originalSelf = (globalThis as Record<string, unknown>).self;

afterEach(() => {
  if (originalXMLHttpRequest === undefined) {
    delete (globalThis as Record<string, unknown>).XMLHttpRequest;
  } else {
    (globalThis as Record<string, unknown>).XMLHttpRequest =
      originalXMLHttpRequest;
  }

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

  if (originalLocation === undefined) {
    delete (globalThis as Record<string, unknown>).location;
  } else {
    (globalThis as Record<string, unknown>).location = originalLocation;
  }

  if (originalSelf === undefined) {
    delete (globalThis as Record<string, unknown>).self;
  } else {
    (globalThis as Record<string, unknown>).self = originalSelf;
  }
});

describe('buildURL', () => {
  test('a replaced key takes the place of its first path pair, every params key under it with it, as URLSearchParams.set() does', () => {
    expect(
      buildURL(undefined, '/x?a=1&page[size]=10&q=z&page[number]=1', {
        'page[number]': 2,
        extra: 1,
        'page[size]': 20,
      }),
    ).toBe('/x?a=1&page%5Bnumber%5D=2&page%5Bsize%5D=20&q=z&extra=1');
  });

  test.each([
    [
      'https://a.test/x?[][1]=old&a=1',
      { 1: 'new' },
      'https://a.test/x?1=new&a=1',
    ],
    ['https://a.test/x?[]x[1]=old', { 1: 'new' }, 'https://a.test/x?1=new'],
    [
      'https://a.test/x?%5B%5D%5B0%5D=old',
      { 0: 'new' },
      'https://a.test/x?0=new',
    ],
    // Not an index as qs writes one, nor an index at all: no name, so kept.
    [
      'https://a.test/x?[][01]=old',
      { '01': 'new' },
      'https://a.test/x?[][01]=old&01=new',
    ],
    // Past what a number holds exactly, qs reads no index either.
    [
      'https://a.test/x?[][9007199254740993]=old',
      { '9007199254740993': 'new' },
      'https://a.test/x?[][9007199254740993]=old&9007199254740993=new',
    ],
    [
      'https://a.test/x?[][9007199254740992]=old',
      { '9007199254740992': 'new' },
      'https://a.test/x?9007199254740992=new',
    ],
    // Empty brackets, and text with a stray ], before the index are passed over.
    ['https://a.test/x?[][][2]=old', { 2: 'new' }, 'https://a.test/x?2=new'],
    ['https://a.test/x?[]]x[][2]=old', { 2: 'new' }, 'https://a.test/x?2=new'],
    // Past the five brackets qs splits a key into, the index is no longer one.
    [
      'https://a.test/x?[][][][][][2]=old',
      { 2: 'new' },
      'https://a.test/x?[][][][][][2]=old&2=new',
    ],
    ['https://a.test/x?[]=old', { 0: 'new' }, 'https://a.test/x?[]=old&0=new'],
  ])(
    'a path key that opens with [] and then an index is that index, as qs reads it: %s',
    (path, params, expected) => {
      expect(buildURL(undefined, path, params)).toBe(expected);
    },
  );

  test.each([
    [
      'https://a.test/x?q=old&a=1',
      { '': { q: 'new' } },
      'https://a.test/x?%5Bq%5D=new&a=1',
    ],
    [
      'https://a.test/x?0=old&a=1',
      { '[]': ['new'] },
      'https://a.test/x?%5B%5D%5B0%5D=new&a=1',
    ],
    // Each pair it writes takes the place of its own key's first pair.
    [
      'https://a.test/x?a=old&keep=1&b=old',
      { '': { a: 'newA', b: 'newB' } },
      'https://a.test/x?%5Ba%5D=newA&keep=1&%5Bb%5D=newB',
    ],
    [
      'https://a.test/x?b=old&keep=1&a=old',
      { a: 'direct', '': { a: 'nested', b: 'newB' } },
      'https://a.test/x?%5Bb%5D=newB&keep=1&a=direct&%5Ba%5D=nested',
    ],
    // A path pair with an empty name of its own is no key the value writes.
    [
      'https://a.test/x?=keep&q=old',
      { '': { q: 'new' } },
      'https://a.test/x?=keep&%5Bq%5D=new',
    ],
  ])(
    'a params key with no name of its own replaces the path pairs under the names its value writes: %s',
    (path, params, expected) => {
      expect(buildURL(undefined, path, params)).toBe(expected);
    },
  );

  test('a named key qs reads back under a longer name still replaces the path pairs under its own', () => {
    // `{ '[id': { q } }` writes `[id[q]=new`, which `qs` reads as `[id[q]`, not `[id`.
    expect(
      buildURL(undefined, 'https://a.test/x?%5Bid=old&keep=1', {
        '[id': { q: 'new' },
      }),
    ).toBe('https://a.test/x?keep=1&%5Bid%5Bq%5D=new');
  });

  test('a large params group replacing a path key is appended pair by pair, not spread into one call', () => {
    const items = Array.from({ length: 5000 }, (_, index) => index);
    const push = Array.prototype.push;
    // A spread hands every pair to one call, which a small stack cannot hold.
    Array.prototype.push = function (this: unknown[], ...values: unknown[]) {
      if (values.length > 1000) {
        throw new RangeError('spread into one call');
      }
      return Reflect.apply(push, this, values);
    };
    let url: string;
    try {
      url = buildURL(undefined, '/x?items=old&keep=1', { items });
    } finally {
      Array.prototype.push = push;
    }
    expect(url.startsWith('/x?items%5B0%5D=0&')).toBe(true);
    expect(url.endsWith('&items%5B4999%5D=4999&keep=1')).toBe(true);
  });

  test.each([
    '/\\evil.test/x',
    '\\evil.test/x',
    '\\\\evil.test',
    '/\t/evil.test',
    '\n/evil.test',
  ])(
    'refuses a path that, joined to a base of /, would name another host: %j',
    (path) => {
      expect(() => buildURL('/', path)).toThrow('would name another host');
    },
  );

  test.each([
    ['/', '/a\\b', '/a\\b'],
    ['/api', '/\\evil.test', '/api/\\evil.test'],
    ['https://a.test', '/\\evil.test', 'https://a.test/\\evil.test'],
  ])('joins a path that stays on the base: %s + %j', (base, path, expected) => {
    expect(buildURL(base, path)).toBe(expected);
  });

  test.each([
    ['https://a.test/x#', 'https://a.test/x?p=1#'],
    ['https://a.test/x?q=2#', 'https://a.test/x?q=2&p=1#'],
  ])('keeps an empty fragment as written: %s', (path, expected) => {
    expect(buildURL(undefined, path, { p: 1 })).toBe(expected);
  });

  test.each([
    ['https://a.test/x?', 'https://a.test/x?'],
    ['https://a.test/x?#', 'https://a.test/x?#'],
    ['https://a.test/x?&', 'https://a.test/x?&'],
    ['https://a.test/x?a=1&&b=2', 'https://a.test/x?a=1&&b=2'],
  ])(
    'keeps the query as written when every param is unset: %s',
    (path, expected) => {
      expect(buildURL(undefined, path, { page: undefined })).toBe(expected);
    },
  );

  test.each([
    ['https://a.test/x?', { c: {} }],
    ['https://a.test/x?a=1&&b=2', { c: [] }],
  ])(
    'keeps the query as written for an empty param the path does not have: %s',
    (path, params) => {
      expect(buildURL(undefined, path, params)).toBe(path);
    },
  );

  test.each([
    [
      'https://a.test/x?a=1&&b=2',
      { page: 3 },
      'https://a.test/x?a=1&&b=2&page=3',
    ],
    ['https://a.test/x?a=1&', { page: 3 }, 'https://a.test/x?a=1&&page=3'],
    ['https://a.test/x?&', { page: 3 }, 'https://a.test/x?&&page=3'],
    ['https://a.test/x?', { page: 3 }, 'https://a.test/x?page=3'],
    [
      'https://a.test/x?a=1&&page=2',
      { page: 3 },
      'https://a.test/x?a=1&&page=3',
    ],
    ['https://a.test/x?page=2&&b=2', { page: [] }, 'https://a.test/x?&b=2'],
    ['https://a.test/x?a=1&#frag', { a: [] }, 'https://a.test/x?#frag'],
    ['https://a.test/x?a=1#frag', { a: [] }, 'https://a.test/x#frag'],
  ])(
    'keeps the empty fields of a query params add to or override: %s',
    (path, params, expected) => {
      expect(buildURL(undefined, path, params)).toBe(expected);
    },
  );

  test.each([
    [{ q: 'a\ud83dxyz' }, '?q=a%EF%BF%BDxyz'],
    [{ q: 'hi \ud83d' }, '?q=hi%20%EF%BF%BD'],
    [{ q: 'a\ude00b' }, '?q=a%EF%BF%BDb'],
    [{ 'k\ud83d': 'v' }, '?k%EF%BF%BD=v'],
    [{ a: { b: ['x\ud83dy'] } }, '?a%5Bb%5D%5B0%5D=x%EF%BF%BDy'],
  ])(
    'sends a lone surrogate as U+FFFD and keeps the character after it: %j',
    (params, query) => {
      expect(buildURL('https://a.test', '/s', params)).toBe(
        `https://a.test/s${query}`,
      );
    },
  );

  test.each([
    ['/s?k%EF%BF%BD=1', { 'k\ud83d': 'v' }, '/s?k%EF%BF%BD=v'],
    [
      '/s?k%EF%BF%BD%5Ba%5D=1',
      { 'k\ud83d': { b: 1 } },
      '/s?k%EF%BF%BD%5Bb%5D=1',
    ],
    [
      '/s?k%F0%9F%90%80=1',
      { 'k\ud83d': 'v' },
      '/s?k%F0%9F%90%80=1&k%EF%BF%BD=v',
    ],
  ])(
    'a params key with a lone surrogate replaces the path pairs sent under the same key: %s',
    (path, params, expected) => {
      expect(buildURL('https://a.test', path, params)).toBe(
        `https://a.test${expected}`,
      );
    },
  );

  test('with a base, only a scheme followed by // leaves it', () => {
    for (const path of [
      'http:evil.test/x',
      'https:evil.test/x',
      'http:/evil.test/x',
      'http:\\\\evil.test/x',
      ' https://evil.test/x',
      '\thttps://evil.test/x',
      'ht\ttps://evil.test/x',
    ]) {
      expect(buildURL('https://a.test', path)).toBe(`https://a.test/${path}`);
    }

    expect(buildURL('https://a.test', 'HTTP://other.test/x')).toBe(
      'http://other.test/x',
    );
    expect(buildURL(undefined, 'http://other.test/x')).toBe(
      'http://other.test/x',
    );
  });

  test.each([
    'http://u:p@[::1:]/x?token=1',
    'http://host:99999/x',
    'http://h:99999/../../../../../admin/delete?id=1',
    'ftp://files.test/a',
    'file:///etc/passwd',
    'foo://bar/x',
  ])(
    'with a base, a scheme:// path that is no valid http(s) URL is left as written: %s',
    (path) => {
      const base = 'http://api.test/v1/public';
      expect(buildURL(base, path)).toBe(path);
      expect(
        resolveAbsoluteURL(buildURL(base, path), base).startsWith(base),
      ).toBe(false);
      expect(
        isAbsoluteWebURL(resolveAbsoluteURL(buildURL(base, path), base)),
      ).toBe(false);
    },
  );

  test('params whose shared objects would write more than MAX_PARAM_ENTRIES entries are refused', () => {
    let shared: Record<string, unknown> = { v: 1 };
    for (let level = 0; level < 40; level++) {
      shared = { l: shared, r: shared };
    }

    const started = performance.now();
    expect(() => buildURL('https://a.test', '/x', { p: shared })).toThrow(
      new RangeError(`Params hold more than ${MAX_PARAM_ENTRIES} entries`),
    );
    // Refused once the budget is spent, not after writing the graph out.
    expect(performance.now() - started).toBeLessThan(5_000);

    let small: Record<string, unknown> = { v: 1 };
    for (let level = 0; level < 10; level++) {
      small = { l: small, r: small };
    }
    expect(
      buildURL('https://a.test', '/x', { p: small }).length,
    ).toBeGreaterThan(1000);
  });

  test('adds no slash when there is no path to join', () => {
    expect(buildURL('https://api.test/v1', '')).toBe('https://api.test/v1');
    expect(buildURL('https://api.test/v1', '?page=2')).toBe(
      'https://api.test/v1?page=2',
    );
    expect(buildURL('https://api.test/v1', '#top')).toBe(
      'https://api.test/v1#top',
    );
    expect(buildURL('https://api.test/v1/', '?page=2')).toBe(
      'https://api.test/v1/?page=2',
    );
    expect(buildURL('https://api.test/v1', '', { page: 2 })).toBe(
      'https://api.test/v1?page=2',
    );
  });

  test('joins base and path', () => {
    expect(buildURL('https://example.com', '/users')).toBe(
      'https://example.com/users',
    );
  });

  test('prevents double slash when base ends with / and path starts with /', () => {
    expect(buildURL('https://example.com/', '/users')).toBe(
      'https://example.com/users',
    );
  });

  test('adds leading slash to path when missing', () => {
    expect(buildURL('https://example.com', 'users')).toBe(
      'https://example.com/users',
    );
  });

  test('uses path alone when base is undefined', () => {
    expect(buildURL(undefined, '/users')).toBe('/users');
  });

  test('appends query params', () => {
    expect(buildURL('https://example.com', '/search', { q: 'hello' })).toBe(
      'https://example.com/search?q=hello',
    );
  });

  test('merges query params when path already contains a query string', () => {
    expect(
      buildURL('https://example.com', '/search?existing=1', {
        added: '2',
      }),
    ).toBe('https://example.com/search?existing=1&added=2');
  });

  test('params override existing query keys when path already contains them', () => {
    expect(
      buildURL('https://example.com', '/search?existing=1&keep=yes', {
        existing: '2',
      }),
    ).toBe('https://example.com/search?existing=2&keep=yes');
  });

  test('a path key holding a tab or newline the URL parser drops is replaced as the key it sends', () => {
    for (const base of ['https://example.com', undefined]) {
      expect(
        buildURL(base, '/x?fi\tlter=old&k\n=1', { filter: 'new', k: '2' }),
      ).toBe(`${base ?? ''}/x?filter=new&k=2`);
    }
  });

  test('a path key holding a lone surrogate the URL parser replaces is replaced as the key it sends', () => {
    expect(buildURL(undefined, '/x?k\uD800=old', { 'k\uFFFD': 'new' })).toBe(
      '/x?k%EF%BF%BD=new',
    );
    expect(buildURL(undefined, '/x?k\uD800=old', { 'k\uD800': 'new' })).toBe(
      '/x?k%EF%BF%BD=new',
    );
  });

  test('a path key that cannot be decoded is replaced as the key the URL parser sends', () => {
    // Sent as `%C3%A9%`, which no decoder reads, so the server keeps that text as the key.
    for (const path of ['/p?\u00e9%=old&k=1', "/p?'%=old&k=1"]) {
      const sent = new URL(path, 'https://example.com').search
        .slice(1)
        .split('=')[0];
      const relative = buildURL('https://example.com', path, { [sent]: 'new' });
      const absolute = buildURL(undefined, `https://example.com${path}`, {
        [sent]: 'new',
      });

      expect(relative).not.toContain('old');
      expect(new URL(relative).search).toBe(new URL(absolute).search);
    }
  });

  test('preserves hash fragments while merging query params', () => {
    expect(
      buildURL('https://example.com', '/search?existing=1#section', {
        added: '2',
      }),
    ).toBe('https://example.com/search?existing=1&added=2#section');
  });

  test('handles nested query params via qs', () => {
    const url = buildURL('https://example.com', '/search', {
      filter: { status: 'active' },
    });
    expect(url).toContain('filter%5Bstatus%5D=active');
  });

  test('omits query string when params is empty', () => {
    expect(buildURL('https://example.com', '/users', {})).toBe(
      'https://example.com/users',
    );
  });

  test('does not join baseURL when path is an absolute http(s) URL', () => {
    expect(buildURL('https://api.example.com', 'https://other.com/api')).toBe(
      'https://other.com/api',
    );
  });

  test('does not join baseURL for protocol-relative path', () => {
    expect(buildURL('https://api.example.com', '//cdn.example.com/x')).toBe(
      '//cdn.example.com/x',
    );
  });

  test('appends params to absolute path without base join', () => {
    expect(
      buildURL('https://api.example.com', 'https://other.com/search', {
        q: 'hi',
      }),
    ).toBe('https://other.com/search?q=hi');
  });

  test('treats uppercase-scheme http(s) URL as absolute (no base join)', () => {
    expect(buildURL('https://api.example.com', 'HTTPS://Other.COM/api')).toBe(
      'https://other.com/api',
    );
  });

  test('a non-http(s) scheme:// URL is not joined with base (ftp, etc.)', () => {
    expect(buildURL('https://api.example.com', 'ftp://files.test/x')).toBe(
      'ftp://files.test/x',
    );
  });
});

describe('buildURL + resolveAbsoluteURL (request pipeline)', () => {
  test('absolute https path is unchanged after resolveAbsoluteURL', () => {
    const base = 'https://api.corp.test';
    const path = 'https://cdn.other.test/assets/x';
    expect(resolveAbsoluteURL(buildURL(base, path), base)).toBe(
      'https://cdn.other.test/assets/x',
    );
  });

  test('protocol-relative path resolves against client baseURL', () => {
    const base = 'https://api.corp.test';
    const path = '//cdn.other.test/y';
    expect(resolveAbsoluteURL(buildURL(base, path), base)).toBe(
      'https://cdn.other.test/y',
    );
  });
});

describe('resolveAbsoluteURLForRuntime', () => {
  test('resolves a relative path against document.baseURI in browser runtimes', () => {
    (globalThis as Record<string, unknown>).window = {
      location: { href: 'https://app.test/shell/index.html' },
    };
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://cdn.test/base/',
    };

    expect(resolveAbsoluteURLForRuntime('/api/users', undefined, true)).toBe(
      'https://cdn.test/api/users',
    );
  });

  test('resolves a protocol-relative path against window.location in browser runtimes', () => {
    (globalThis as Record<string, unknown>).window = {
      location: { href: 'https://app.test/shell/index.html' },
    };
    (globalThis as Record<string, unknown>).document = {};

    expect(
      resolveAbsoluteURLForRuntime('//cdn.test/assets/app.js', undefined, true),
    ).toBe('https://cdn.test/assets/app.js');
  });

  test('uses self.location when page globals are unavailable', () => {
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).self = {
      location: { href: 'https://worker.test/worker.js' },
    };

    expect(resolveAbsoluteURLForRuntime('/api/users', undefined, true)).toBe(
      'https://worker.test/api/users',
    );
  });

  test('resolves a path-relative URL against the page as a document, as fetch does', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://app.test/dir/page',
    };

    expect(resolveAbsoluteURLForRuntime('api/start', undefined, true)).toBe(
      'https://app.test/dir/api/start',
    );
    // A path the client has already joined to a relative baseURL (`buildURL`) resolves
    // against the page the same way.
    expect(resolveAbsoluteURLForRuntime('api/users', undefined, true)).toBe(
      'https://app.test/dir/api/users',
    );
    // An absolute baseURL keeps its directory rule, ahead of the page.
    expect(
      resolveAbsoluteURLForRuntime('users', 'https://x.test/api', true),
    ).toBe('https://x.test/api/users');
  });

  test('a page base that is no URL leaves an absolute URL read on its own', () => {
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).document = { baseURI: 'not a url' };

    expect(
      resolveAbsoluteURLForRuntime('https://api.test/x', undefined, true),
    ).toBe('https://api.test/x');
    expect(resolveBrowserRequestURL('https://api.test/x')).toBe(
      'https://api.test/x',
    );
    expect(resolveBrowserRequestURL('/x')).toBeUndefined();
  });

  test("a worker's location resolves a same-scheme URL with no slashes", () => {
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).self = {
      location: { href: 'https://worker.test/js/worker.js' },
    };

    expect(resolveBrowserRequestURL('https:next')).toBe(
      'https://worker.test/js/next',
    );
  });

  test('leaves relative paths unresolved on non-browser runtimes', () => {
    (globalThis as Record<string, unknown>).window = {
      location: { href: 'https://app.test/shell/index.html' },
    };
    (globalThis as Record<string, unknown>).document = {
      baseURI: 'https://cdn.test/base/',
    };

    expect(resolveAbsoluteURLForRuntime('/api/users', undefined, false)).toBe(
      '/api/users',
    );
  });
});

describe('resolveAbsoluteURL', () => {
  test('returns normalized href for absolute url', () => {
    expect(resolveAbsoluteURL('https://Example.Com/path')).toBe(
      'https://example.com/path',
    );
  });

  test('resolves path against baseURL', () => {
    expect(resolveAbsoluteURL('/api/x', 'https://host.test')).toBe(
      'https://host.test/api/x',
    );
  });

  test('resolves protocol-relative against baseURL', () => {
    expect(resolveAbsoluteURL('//other.test/p', 'https://host.test/')).toBe(
      'https://other.test/p',
    );
  });

  test('leaves path-only url unchanged when baseURL is missing', () => {
    expect(resolveAbsoluteURL('/only')).toBe('/only');
  });
});

describe('stripCrossOriginURLCredentials', () => {
  test('strips a protocol-relative target when the initial URL is unparseable', () => {
    expect(
      stripCrossOriginURLCredentials(
        '//user:secret@evil.test/collect',
        'not a URL',
      ),
    ).toBe('//evil.test/collect');
  });

  test.each([
    ['a bracketed host that is no address', '//u:p@[::1:]/x', '//@[::1:]/x'],
    ['a port out of range', '//u:p@h:99999/x', '//@h:99999/x'],
  ])(
    'cuts the credentials from a protocol-relative target with %s, which does not parse',
    (_label, target, expected) => {
      expect(stripCrossOriginURLCredentials(target, 'not a URL')).toBe(
        expected,
      );
    },
  );

  test('does not rewrite a credential-free protocol-relative target', () => {
    expect(
      stripCrossOriginURLCredentials('//cdn.test/a/../asset', 'not a URL'),
    ).toBe('//cdn.test/a/../asset');
  });
});

describe('URL userinfo removal', () => {
  test('a URL the parser refuses is cut as the parser reads it, without tabs, newlines or edge controls', () => {
    for (const location of [
      'ht\ttps://u:p@h.test:99999/x',
      'h\nttps://u:p@h.test:99999/x',
      '\u0001https://u:p@h.test:99999/x',
      'https://u:\rp@h.test:99999/x',
    ]) {
      const stripped = stripURLCredentials(location);
      expect(stripped).toBe('https://@h.test:99999/x');
      expect(() => new URL(stripped)).toThrow();
    }
  });

  test('a refused URL with a long run of spaces inside it is cut in linear time', () => {
    const spaces = ' '.repeat(120_000);
    const started = performance.now();

    expect(stripURLCredentials(`http://u:p@a${spaces}b/`)).toBe(
      `http://@a${spaces}b/`,
    );
    expect(stripURLCredentials(` \u0001http://u:p@a${spaces}b/ `)).toBe(
      `http://@a${spaces}b/`,
    );
    // Linear, this takes about a millisecond. A quadratic trim, as an unanchored
    // `[\u0000- ]+$` regex is on an inner run of spaces, takes about 16 seconds on
    // these two, so the bound leaves a slow runner room either way. No count stands in
    // for the clock: a regex does its work where no spy can see it.
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('a URL the parser refuses has the userinfo of its authority cut as written', () => {
    // A `Location` with a port out of range or a broken IPv6 literal is still recorded
    // in the redirect history and reported, so its credentials must not be.
    // The `@` is kept, so the host after it reads as before and is still refused.
    expect(stripURLCredentials('https://admin:secret@b.test:99999/x')).toBe(
      'https://@b.test:99999/x',
    );
    expect(stripURLCredentials('https://a:b@c@[bad/x?q=1#f')).toBe(
      'https://@[bad/x?q=1#f',
    );
    expect(stripURLCredentials('HTTPS:\\\\u:p@[bad\\x')).toBe(
      'HTTPS:\\\\@[bad\\x',
    );
    // Cut with the `@`, these would read as `https://evil.test/x`.
    for (const location of [
      'https://u:p@/evil.test/x',
      'https://u:p@\\evil.test/x',
    ]) {
      const stripped = stripURLCredentials(location);
      expect(stripped).not.toContain('u:p');
      expect(() => new URL(stripped)).toThrow();
    }
    // A special scheme's authority may follow any number of slashes, none included.
    expect(stripURLCredentials('https:admin:secret@evil.test:99999/')).toBe(
      'https:@evil.test:99999/',
    );
    expect(stripURLCredentials('https:/u:p@b.test:99999/x')).toBe(
      'https:/@b.test:99999/x',
    );
    // An `@` outside the authority, or no authority at all, is left alone.
    expect(stripURLCredentials('https://b.test:99999/x?u=a@b')).toBe(
      'https://b.test:99999/x?u=a@b',
    );
    expect(stripURLCredentials('not a url @x')).toBe('not a url @x');
  });

  test('every userinfo remover keeps an absolute URL absolute and a network-path reference in its network-path form', () => {
    const cases: Array<[string, string]> = [
      [stripURLCredentials('https://u:p@a.test/x?q#h'), 'https://a.test/x?q#h'],
      [stripURLCredentials('https://u@a.test/x'), 'https://a.test/x'],
      // Unparseable initial URL: a network-path target loses its userinfo, an absolute one too.
      [
        stripCrossOriginURLCredentials('//u:p@b.test/x', 'not a URL'),
        '//b.test/x',
      ],
      [
        stripCrossOriginURLCredentials('https://u:p@b.test/x', 'not a URL'),
        'https://b.test/x',
      ],
      // A cross-origin target against a parseable initial URL.
      [
        stripCrossOriginURLCredentials('//u:p@b.test/x', 'https://a.test/'),
        '//b.test/x',
      ],
      [
        stripCrossOriginURLCredentials(
          'https://u:p@b.test/x',
          'https://a.test/',
        ),
        'https://b.test/x',
      ],
      // A same-origin target carrying the request's own userinfo.
      [
        reportedRedirectTarget('//u:p@a.test/next', 'https://u:p@a.test/start'),
        '//a.test/next',
      ],
      [
        reportedRedirectTarget(
          'https://u:p@a.test/next',
          'https://u:p@a.test/start',
        ),
        'https://a.test/next',
      ],
    ];

    for (const [actual, expected] of cases) {
      expect(actual).toBe(expected);
    }
  });
});

describe('mergeHeaders', () => {
  test('merges multiple header sets', () => {
    expect(
      mergeHeaders(
        { 'content-type': 'text/plain' },
        { authorization: 'Bearer x' },
      ),
    ).toEqual({ 'content-type': 'text/plain', authorization: 'Bearer x' });
  });

  test('later sets win on conflict', () => {
    expect(
      mergeHeaders(
        { 'content-type': 'text/plain' },
        { 'content-type': 'application/json' },
      ),
    ).toEqual({ 'content-type': 'application/json' });
  });

  test('names differing only in case are one conflict: the last wins', () => {
    expect(
      mergeHeaders({ 'Content-Type': 'text/plain', 'content-type': 'a/b' }),
    ).toEqual({ 'content-type': 'a/b' });
  });

  test('lowercases keys from all sets', () => {
    expect(mergeHeaders({ Authorization: 'Bearer x' })).toEqual({
      authorization: 'Bearer x',
    });
  });

  test('response header records keep a __proto__ header as an own key', () => {
    const fetchHeaders = extractFetchHeaders(
      new Headers([
        ['__proto__', 'a'],
        ['x-ok', '1'],
      ]),
    );
    expect(
      Object.getOwnPropertyDescriptor(fetchHeaders, '__proto__')?.value,
    ).toBe('a');

    const normalized = normalizeAdapterResponseHeaders(
      JSON.parse('{"__proto__": ["a", "b"]}') as Record<string, string[]>,
    );
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(normalized, '__proto__')?.value,
    ).toBe('a, b');
  });

  test('keeps a __proto__ header as an own key', () => {
    const source = JSON.parse(
      '{"__proto__": ["a", "b"], "x-ok": "1"}',
    ) as Record<string, string | string[]>;
    const merged = mergeHeaders(source);

    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(merged, '__proto__')?.value).toEqual(
      ['a', 'b'],
    );
    expect(merged['x-ok']).toBe('1');
  });

  test('skips undefined sets', () => {
    expect(mergeHeaders({ 'content-type': 'text/plain' }, undefined)).toEqual({
      'content-type': 'text/plain',
    });
  });

  test('returns empty object with no arguments', () => {
    expect(mergeHeaders()).toEqual({});
  });

  test('preserves multi-value arrays when merged', () => {
    expect(
      mergeHeaders({
        accept: ['application/json', 'text/plain'],
      }),
    ).toEqual({
      accept: ['application/json', 'text/plain'],
    });
  });

  test('collapses single-value arrays to a plain string', () => {
    expect(
      mergeHeaders({
        accept: ['application/json'],
      }),
    ).toEqual({
      accept: 'application/json',
    });
  });

  test('later arrays replace earlier scalar values wholesale', () => {
    expect(
      mergeHeaders(
        { accept: 'application/json' },
        { accept: ['text/plain', 'application/xml'] },
      ),
    ).toEqual({
      accept: ['text/plain', 'application/xml'],
    });
  });
});

describe('mergeObservedHeaders', () => {
  test('lowercases keys and preserves array values', () => {
    expect(
      mergeObservedHeaders(
        { Authorization: 'Bearer x' },
        { Accept: ['application/json', 'text/plain'] },
      ),
    ).toEqual({
      authorization: 'Bearer x',
      accept: ['application/json', 'text/plain'],
    });
  });

  test('later sets win on conflict', () => {
    expect(
      mergeObservedHeaders(
        { Accept: 'application/json' },
        { accept: ['text/plain'] },
      ),
    ).toEqual({
      accept: ['text/plain'],
    });
  });

  test('coerces scalars to strings and skips undefined values', () => {
    expect(
      mergeObservedHeaders({
        'Content-Type': 'application/json',
        'X-Count': 3,
        'X-Skip': undefined,
      }),
    ).toEqual({
      'content-type': 'application/json',
      'x-count': '3',
    });
  });

  test('a __proto__ header stays an own key through materialization', () => {
    const source = JSON.parse('{"__proto__": ["a", "b"]}') as Record<
      string,
      string[]
    >;
    const normalized = mergeObservedHeaders(source);
    const materialized = materializeRequestHeaders(normalized);

    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(normalized, '__proto__')?.value,
    ).toEqual(['a', 'b']);
    expect(Object.getPrototypeOf(materialized)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(materialized, '__proto__')?.value,
    ).toBe('a, b');
  });
});

describe('parseContentType', () => {
  test('returns json for application/json', () => {
    expect(parseContentType('application/json')).toBe('json');
  });

  test('returns json for text/json, a JSON MIME type of the MIME Sniffing standard', () => {
    expect(parseContentType('text/json')).toBe('json');
    expect(parseContentType('Text/JSON; charset=utf-8')).toBe('json');
  });

  test('returns json for +json vendor types', () => {
    expect(parseContentType('application/vnd.api+json')).toBe('json');
  });

  test('returns text for text/* types', () => {
    expect(parseContentType('text/plain')).toBe('text');
    expect(parseContentType('text/html')).toBe('text');
  });

  test('returns text for application/x-www-form-urlencoded', () => {
    expect(parseContentType('application/x-www-form-urlencoded')).toBe('text');
  });

  test('returns binary for unrecognized types', () => {
    expect(parseContentType('application/octet-stream')).toBe('binary');
    expect(parseContentType('image/png')).toBe('binary');
  });

  test('returns binary for undefined', () => {
    expect(parseContentType(undefined)).toBe('binary');
  });

  test('is case-insensitive', () => {
    expect(parseContentType('Application/JSON')).toBe('json');
    expect(parseContentType('Text/Plain')).toBe('text');
  });
});

describe('content-type matching', () => {
  test('a media type is trimmed of HTTP whitespace and lowercased in ASCII only', () => {
    expect(parseContentType(' Application/JSON\t; charset=utf-8')).toBe('json');
    // NO-BREAK SPACE is not HTTP whitespace, so the media type is not `application/json`.
    expect(parseContentType('\u00A0application/json')).toBe('binary');
    // KELVIN SIGN: `toLowerCase` folds it into `k`, the Fetch standard does not.
    expect(
      matchesFilter(
        { contentTypeHeaders: ['text/markdown'] },
        { contentTypeHeader: 'text/mar\u212Adown' },
        'response',
      ),
    ).toBe(false);
    expect(
      matchesFilter(
        { contentTypeHeaders: ['text/markdown'] },
        { contentTypeHeader: 'TEXT/MARKDOWN' },
        'response',
      ),
    ).toBe(true);
  });
});

describe('assertSupportedAdapterRuntimeAndConfig', () => {
  // This block is the supported adapter/runtime matrix enforced at client
  // construction time.

  describe('redirect config invariants', () => {
    test('rejects maxRedirects when followRedirects is false', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { followRedirects: false, maxRedirects: 1 },
          'mock',
          false,
        ),
      ).toThrow(/maxRedirects requires followRedirects: true/i);
    });

    test('rejects maxRedirects without followRedirects: true', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { maxRedirects: 3 },
          'mock',
          false,
        ),
      ).toThrow(/maxRedirects requires followRedirects: true/i);
    });

    test.each([true, false, undefined])(
      'accepts a null maxRedirects as unset when followRedirects is %p',
      (shouldFollowRedirects) => {
        expect(() =>
          assertSupportedAdapterRuntimeAndConfig(
            {
              followRedirects: shouldFollowRedirects,
              maxRedirects: null as unknown as undefined,
            },
            'mock',
            false,
          ),
        ).not.toThrow();
      },
    );

    test('rejects non-positive maxRedirects when followRedirects is true', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { followRedirects: true, maxRedirects: 0 },
          'mock',
          false,
        ),
      ).toThrow(
        /maxRedirects must be an integer greater than or equal to 1 when followRedirects is true/i,
      );
    });
  });

  describe('fetch in browser', () => {
    test('allows relative baseURL prefixes', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { baseURL: '/api' },
          'fetch',
          true,
        ),
      ).not.toThrow();
    });

    test('rejects cookieJar usage', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { cookieJar: new CookieJar() },
          'fetch',
          true,
        ),
      ).toThrow(
        /cookieJar is not supported with FetchAdapter in browser environments/i,
      );
    });

    test('rejects userAgent usage', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { userAgent: 'test-agent' },
          'fetch',
          true,
        ),
      ).toThrow(/userAgent is not supported with FetchAdapter/i);
    });

    test('rejects redirect handling', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { followRedirects: true },
          'fetch',
          true,
        ),
      ).toThrow(
        /redirect handling is not supported with FetchAdapter in browser environments/i,
      );
    });
  });

  describe('xhr in browser', () => {
    test('allows relative baseURL prefixes', () => {
      (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { baseURL: '/api' },
          'xhr',
          true,
        ),
      ).not.toThrow();
    });

    test('rejects cookieJar usage', () => {
      (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { cookieJar: new CookieJar() },
          'xhr',
          true,
        ),
      ).toThrow(/cookieJar is not supported with XHRAdapter/i);
    });

    test('rejects userAgent usage', () => {
      (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { userAgent: 'test-agent' },
          'xhr',
          true,
        ),
      ).toThrow(/userAgent is not supported with XHRAdapter/i);
    });

    test('rejects redirect handling', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { followRedirects: true },
          'xhr',
          true,
        ),
      ).toThrow(/redirect handling is not supported with XHRAdapter/i);
    });
  });

  describe('mock in browser', () => {
    test('allows cookieJar and redirect following', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          {
            cookieJar: new CookieJar(),
            followRedirects: true,
            maxRedirects: 5,
          },
          'mock',
          true,
        ),
      ).not.toThrow();
    });

    test('rejects relative baseURL prefixes', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { baseURL: '/api' },
          'mock',
          true,
        ),
      ).toThrow(/baseURL must be an absolute http\(s\) URL/i);
    });
  });

  describe('node adapter', () => {
    test('rejects browser runtime', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig({}, 'node', true),
      ).toThrow(/Node adapter is not supported in browser environments/i);
    });

    test('allows server runtime', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig({}, 'node', false),
      ).not.toThrow();
    });

    test('rejects relative baseURL prefixes', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { baseURL: '/api' },
          'node',
          false,
        ),
      ).toThrow(/baseURL must be an absolute http\(s\) URL/i);
    });
  });

  describe('fetch in server runtime', () => {
    test('rejects relative baseURL prefixes', () => {
      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { baseURL: '/api' },
          'fetch',
          false,
        ),
      ).toThrow(/baseURL must be an absolute http\(s\) URL/i);
    });
  });

  describe('xhr in server runtime', () => {
    test('rejects when XMLHttpRequest is unavailable', () => {
      delete (globalThis as Record<string, unknown>).XMLHttpRequest;

      expect(() =>
        assertSupportedAdapterRuntimeAndConfig({}, 'xhr', false),
      ).toThrow(
        /XHRAdapter is not supported when XMLHttpRequest is unavailable/i,
      );
    });

    test('allows a test shim when XMLHttpRequest is present', () => {
      (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

      expect(() =>
        assertSupportedAdapterRuntimeAndConfig({}, 'xhr', false),
      ).not.toThrow();
    });

    test('rejects redirect handling even when XMLHttpRequest is present', () => {
      (globalThis as Record<string, unknown>).XMLHttpRequest = class {};

      expect(() =>
        assertSupportedAdapterRuntimeAndConfig(
          { followRedirects: true },
          'xhr',
          false,
        ),
      ).toThrow(/redirect handling is not supported with XHRAdapter/i);
    });
  });
});

describe('extractFetchHeaders', () => {
  test("takes node-fetch's raw() Set-Cookie fields, each whole", () => {
    const field = 'sid=abc; Path=/reports,archive';
    const headers = new Headers([['set-cookie', field]]);
    Object.defineProperty(headers, 'getSetCookie', { value: undefined });
    Object.defineProperty(headers, 'raw', {
      value: () => ({ 'set-cookie': [field] }),
    });

    expect(extractFetchHeaders(headers)['set-cookie']).toEqual([field]);
  });

  test("takes every raw() Set-Cookie field by index, whatever the array's iterator yields", () => {
    const fields = ['a=1', 'b=2'];
    Object.defineProperty(fields, Symbol.iterator, {
      value: function* () {
        yield 'a=1';
      },
    });
    const headers = new Headers();
    Object.defineProperty(headers, 'getSetCookie', { value: undefined });
    Object.defineProperty(headers, 'raw', {
      value: () => ({ 'set-cookie': fields }),
    });

    expect(extractFetchHeaders(headers)['set-cookie']).toEqual(['a=1', 'b=2']);
  });

  test('skips a hole in a raw() Set-Cookie array, keeping the fields around it', () => {
    // eslint-disable-next-line no-sparse-arrays
    const fields = ['a=1', , 'b=2'];
    const headers = new Headers();
    Object.defineProperty(headers, 'getSetCookie', { value: undefined });
    Object.defineProperty(headers, 'raw', {
      value: () => ({ 'set-cookie': fields }),
    });

    expect(extractFetchHeaders(headers)['set-cookie']).toEqual(['a=1', 'b=2']);
  });

  test("takes node-fetch 2's raw() Set-Cookie under the name's own case", () => {
    const field = 'sid=abc; Path=/';
    const headers = new Headers([['set-cookie', field]]);
    Object.defineProperty(headers, 'getSetCookie', { value: undefined });
    Object.defineProperty(headers, 'raw', {
      value: () => ({ 'Set-Cookie': [field] }),
    });

    expect(extractFetchHeaders(headers)['set-cookie']).toEqual([field]);
  });

  test.each(['/files/Project, /summary.pdf', '/a, /a', ', /b'])(
    'keeps a Location fetch joined whole, as fetch follows it: %s',
    (location) => {
      const headers = new Headers();
      headers.set('location', location);

      expect(extractFetchHeaders(headers)['location']).toBe(location);
    },
  );

  test('keeps a Location fetch joined from separate fields whole too', () => {
    const headers = new Headers();
    headers.append('location', '/a');
    headers.append('location', '/b');

    expect(extractFetchHeaders(headers)['location']).toBe('/a, /b');
  });

  test('extracts regular headers as strings', () => {
    const headers = new Headers({ 'content-type': 'application/json' });
    expect(extractFetchHeaders(headers)).toMatchObject({
      'content-type': 'application/json',
    });
  });

  test('lowercases header keys', () => {
    const headers = new Headers({ Authorization: 'Bearer x' });
    const result = extractFetchHeaders(headers);
    expect(result['authorization']).toBe('Bearer x');
  });

  test('extracts set-cookie via getSetCookie() as string[]', () => {
    const headers = new Headers();
    headers.append('set-cookie', 'a=1');
    headers.append('set-cookie', 'b=2');
    const result = extractFetchHeaders(headers);
    expect(Array.isArray(result['set-cookie'])).toBe(true);
    expect(result['set-cookie']).toContain('a=1');
    expect(result['set-cookie']).toContain('b=2');
  });

  test('omits set-cookie from regular entries loop', () => {
    const headers = new Headers({ 'set-cookie': 'a=1' });
    // The set-cookie key should only appear via getSetCookie path, not duplicated
    const result = extractFetchHeaders(headers);
    expect(result['set-cookie']).toBeDefined();
    // Should be string[], not a plain string from the entries() loop
    expect(Array.isArray(result['set-cookie'])).toBe(true);
  });

  test('returns empty object for empty headers', () => {
    expect(extractFetchHeaders(new Headers())).toEqual({});
  });

  test.each([
    'a=1, b=2',
    'a=1, b = 2',
    'prefs=a,b=c; Path=/',
    'a=1; Expires=Wed, 21 Oct 2099 07:28:00 GMT, b=2',
    'safe=1; Secure; Path=/restricted, admin=1',
    'safe=1; Extension=value, admin=1; Path=/',
  ])('rejects ambiguous fallback cookie boundaries: %s', (raw) => {
    const headers = {
      entries: function* () {
        yield ['set-cookie', raw];
        yield ['content-type', 'application/json'];
      },
      get: () => raw,
    } as unknown as Headers;
    const extracted = extractFetchHeaders(headers);
    expect(extracted).toEqual({ 'content-type': 'application/json' });
    const jar = new CookieJar();
    jar.processResponseHeaders(extracted, 'https://example.com/');
    expect(jar.getAllCookies()).toEqual([]);
  });

  // Within the 400-day cookie lifetime cap.
  const inAMonth = new Date(
    Math.floor((Date.now() + 30 * 86_400_000) / 1000) * 1000,
  );
  test.each(['a=1', `a=1; Expires=${inAMonth.toUTCString()}`])(
    'preserves an unambiguous fallback cookie: %s',
    (raw) => {
      const headers = {
        entries: function* () {
          yield ['set-cookie', raw];
        },
        get: () => raw,
      } as unknown as Headers;
      const extracted = extractFetchHeaders(headers);
      expect(extracted['set-cookie']).toEqual([raw]);
      const jar = new CookieJar();
      jar.processResponseHeaders(extracted, 'https://example.com/');
      expect(jar.getCookieHeaderString('https://example.com/')).toBe('a=1');
      if (raw.includes('Expires=')) {
        expect(
          jar.getCookieFor('a', 'https://example.com/')?.expires?.getTime(),
        ).toBe(inAMonth.getTime());
      }
    },
  );

  test('preserves exact cookie lines with comma-containing attributes via getSetCookie', () => {
    const raw = 'safe=1; Secure; Path=/restricted, admin=1';
    const headers = new Headers({ 'set-cookie': raw });
    const extracted = extractFetchHeaders(headers);
    expect(extracted['set-cookie']).toEqual([raw]);
    const jar = new CookieJar();
    jar.processResponseHeaders(extracted, 'https://example.com/');
    expect(jar.getAllCookies()).toHaveLength(1);
    expect(jar.getAllCookies()[0].path).toBe('/restricted, admin=1');
    expect(jar.getCookieHeaderString('https://example.com/')).toBe('');
  });
});

describe('normalizeAdapterResponseHeaders', () => {
  test('a sparse header array is read by its entries, not walked to its length', () => {
    const { value, reads } = countedSparseHeaderValue();
    const copySpy = spyOn(arrayCopy, 'copyOwnEntries');

    try {
      expect(normalizeAdapterResponseHeaders({ 'x-a': value })).toEqual({
        'x-a': 'x',
      });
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

  test('names a refused value by its header only when the name is a token', () => {
    // A whole header line used as the key would put its credential in the message.
    let message = '';
    try {
      normalizeAdapterResponseHeaders({
        'Authorization: Bearer abc123': {},
      } as unknown as Record<string, string>);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      'HTTPClient adapter answered with a header name whose value is not a string or finite number',
    );
    expect(message.toLowerCase()).not.toContain('bearer');
    expect(message).not.toContain('abc123');
    expect(() =>
      normalizeAdapterResponseHeaders({
        'x-count': {},
      } as unknown as Record<string, string>),
    ).toThrow(
      "HTTPClient adapter answered with header 'x-count' whose value is not a string or finite number",
    );
  });

  test('lowercases keys', () => {
    expect(
      normalizeAdapterResponseHeaders({
        'Content-Type': 'application/json',
        Authorization: 'Bearer x',
      }),
    ).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer x',
    });
  });

  test('a repeated Location keeps its first value that is not empty, or its first when all are', () => {
    expect(
      normalizeAdapterResponseHeaders({ location: ['', ' ', '/next', '/b'] })
        .location,
    ).toBe('/next');
    expect(
      normalizeAdapterResponseHeaders({ Location: '', location: '/next' })
        .location,
    ).toBe('/next');
    expect(
      normalizeAdapterResponseHeaders({ location: ['/a', ''] }).location,
    ).toBe('/a');
    expect(
      normalizeAdapterResponseHeaders({ location: ['', ''] }).location,
    ).toBe('');
  });

  test('keys that collide after lowercasing are read as a repeated header', () => {
    expect(
      normalizeAdapterResponseHeaders({
        'Content-Type': 'text/plain',
        'CONTENT-TYPE': 'application/json',
        Link: '<a>',
        LINK: '<b>',
      }),
    ).toEqual({ 'content-type': 'text/plain', link: '<a>, <b>' });
  });

  test('merges set-cookie lines from keys that differ only by case', () => {
    expect(
      normalizeAdapterResponseHeaders({
        'Set-Cookie': ['a=1; Path=/'],
        'set-cookie': ['b=2; Path=/'],
      }),
    ).toEqual({ 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'] });
  });

  test('wraps a single Set-Cookie string as a one-element array', () => {
    expect(
      normalizeAdapterResponseHeaders({
        'Set-Cookie': 'a=1; Path=/',
      }),
    ).toEqual({ 'set-cookie': ['a=1; Path=/'] });
  });

  test('leaves lowercase set-cookie arrays unchanged', () => {
    expect(
      normalizeAdapterResponseHeaders({
        'set-cookie': ['a=1', 'b=2'],
      }),
    ).toEqual({ 'set-cookie': ['a=1', 'b=2'] });
  });
});

describe('scalarHeader', () => {
  test('returns a plain string value', () => {
    expect(
      scalarHeader({ 'content-type': 'application/json' }, 'content-type'),
    ).toBe('application/json');
  });

  test('returns first element when value is an array', () => {
    expect(scalarHeader({ 'x-foo': ['a', 'b'] }, 'x-foo')).toBe('a');
  });

  test('returns undefined for a missing key', () => {
    expect(scalarHeader({}, 'content-type')).toBeUndefined();
  });

  test('does not read mixed-case keys (caller must normalize first)', () => {
    expect(
      scalarHeader({ 'Content-Type': 'application/json' }, 'content-type'),
    ).toBeUndefined();
  });
});

describe('derivedRedirectFields', () => {
  test('resolves an absolute location header', () => {
    expect(
      derivedRedirectFields('https://example.com/start', 301, {
        location: 'https://other.test/next',
      }),
    ).toEqual({
      wasRedirectDetected: true,
      detectedRedirectURL: 'https://other.test/next',
    });
  });

  test('resolves a relative location header against the request URL', () => {
    expect(
      derivedRedirectFields('https://example.com/start', 302, {
        location: '/next',
      }).detectedRedirectURL,
    ).toBe('https://example.com/next');
  });

  test('reports no redirect for non-redirect statuses', () => {
    expect(
      derivedRedirectFields('https://example.com/start', 200, {
        location: '/next',
      }),
    ).toEqual({ wasRedirectDetected: false });
  });

  test('reports a redirect with no target when location is missing', () => {
    expect(derivedRedirectFields('https://example.com/start', 301, {})).toEqual(
      { wasRedirectDetected: true },
    );
  });

  test('reports no target when the location cannot be resolved', () => {
    expect(
      derivedRedirectFields('https://example.com/start', 301, {
        location: 'http://[bad',
      }),
    ).toEqual({ wasRedirectDetected: true });
    expect(
      derivedRedirectFields('not a url', 301, {
        location: '%%%bad%%%',
      }),
    ).toEqual({ wasRedirectDetected: true });
  });

  test('resolves an absolute location when the request URL does not parse', () => {
    expect(
      derivedRedirectFields('not a url', 301, {
        location: 'https://ok.test/next',
      }).detectedRedirectURL,
    ).toBe('https://ok.test/next');
  });
});

describe('isBrowserEnvironment', () => {
  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalSelf = (globalThis as any).self;
  const originalWorkerGlobalScope = (globalThis as any).WorkerGlobalScope;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }

    if (originalDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = originalDocument;
    }

    if (originalSelf === undefined) {
      delete (globalThis as any).self;
    } else {
      (globalThis as any).self = originalSelf;
    }

    if (originalWorkerGlobalScope === undefined) {
      delete (globalThis as any).WorkerGlobalScope;
    } else {
      (globalThis as any).WorkerGlobalScope = originalWorkerGlobalScope;
    }
  });

  test('returns true when window and document are defined', () => {
    (globalThis as any).window = {};
    (globalThis as any).document = {};

    expect(isBrowserEnvironment()).toBe(true);
  });

  test('returns false when window is missing', () => {
    delete (globalThis as any).window;
    (globalThis as any).document = {};

    expect(isBrowserEnvironment()).toBe(false);
  });

  test('returns false when document is missing and worker globals are absent', () => {
    (globalThis as any).window = {};
    delete (globalThis as any).document;
    delete (globalThis as any).self;
    delete (globalThis as any).WorkerGlobalScope;

    expect(isBrowserEnvironment()).toBe(false);
  });

  test('returns true in worker-like runtimes without window or document', () => {
    class FakeWorkerGlobalScope {}

    delete (globalThis as any).window;
    delete (globalThis as any).document;
    (globalThis as any).WorkerGlobalScope = FakeWorkerGlobalScope;
    (globalThis as any).self = Object.create(FakeWorkerGlobalScope.prototype);

    expect(isBrowserEnvironment()).toBe(true);
  });
});

describe('serializeBody', () => {
  test('returns null body and null contentType for null', () => {
    expect(serializeBody(null)).toEqual({ body: null, contentType: null });
  });

  test('returns null body and null contentType for undefined', () => {
    expect(serializeBody(undefined)).toEqual({ body: null, contentType: null });
  });

  test('serializes string as text/plain', () => {
    expect(serializeBody('hello')).toEqual({
      body: 'hello',
      contentType: 'text/plain; charset=utf-8',
    });
  });

  test('serializes Uint8Array as application/octet-stream', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(serializeBody(bytes)).toEqual({
      body: bytes,
      contentType: 'application/octet-stream',
    });
  });

  test('serializes plain objects as JSON', () => {
    const result = serializeBody({ a: 1 });
    expect(result.contentType).toBe('application/json; charset=utf-8');
    expect(result.body).toBe(JSON.stringify({ a: 1 }));
  });

  test('serializes arrays as JSON', () => {
    const result = serializeBody([1, 2, 3]);
    expect(result.contentType).toBe('application/json; charset=utf-8');
    expect(result.body).toBe('[1,2,3]');
  });

  test('FormData passed as body returns null contentType', () => {
    const fd = new FormData();
    fd.append('key', 'value');
    expect(serializeBody(fd)).toEqual({
      body: fd,
      contentType: null,
    });
  });

  test('throws for unsupported object-like body types', () => {
    expect(() => serializeBody(new URLSearchParams({ a: '1' }))).toThrow(
      /Unsupported request body type/i,
    );
  });
});

describe('extractHostname', () => {
  test('extracts hostname from a valid URL', () => {
    expect(extractHostname('https://api.example.com/path')).toBe(
      'api.example.com',
    );
  });

  test('returns empty string for an invalid URL', () => {
    expect(extractHostname('not-a-url')).toBe('');
  });

  test('returns empty string for an empty string', () => {
    expect(extractHostname('')).toBe('');
  });
});

describe('matchesHostPattern', () => {
  test('matches exact hostname', () => {
    expect(matchesHostPattern('example.com', 'example.com')).toBe(true);
  });

  test('exact match is case-insensitive', () => {
    expect(matchesHostPattern('Example.COM', 'example.com')).toBe(true);
  });

  test('does not match different exact hostname', () => {
    expect(matchesHostPattern('other.com', 'example.com')).toBe(false);
  });

  describe('* (single-label wildcard)', () => {
    test('matches one subdomain label', () => {
      expect(matchesHostPattern('api.example.com', '*.example.com')).toBe(true);
    });

    test('does not match the apex domain', () => {
      expect(matchesHostPattern('example.com', '*.example.com')).toBe(false);
    });

    test('does not match a different domain', () => {
      expect(matchesHostPattern('api.other.com', '*.example.com')).toBe(false);
    });

    test('does not match deeper nesting (use ** for that)', () => {
      expect(matchesHostPattern('a.b.example.com', '*.example.com')).toBe(
        false,
      );
    });
  });

  describe('** (multi-label wildcard)', () => {
    test('matches one subdomain label', () => {
      expect(matchesHostPattern('api.example.com', '**.example.com')).toBe(
        true,
      );
    });

    test('matches deeply nested subdomains', () => {
      expect(matchesHostPattern('a.b.example.com', '**.example.com')).toBe(
        true,
      );
    });

    test('does not match the apex domain', () => {
      expect(matchesHostPattern('example.com', '**.example.com')).toBe(false);
    });
  });

  describe('* (global wildcard)', () => {
    test('matches any hostname including apex', () => {
      expect(matchesHostPattern('example.com', '*')).toBe(true);
    });

    test('matches subdomains', () => {
      expect(matchesHostPattern('api.example.com', '*')).toBe(true);
    });
  });

  // Written out, a tail a CORS allowlist refuses is the caller's choice, and matched.
  describe('public suffix and pseudo-TLD tails', () => {
    test.each([
      ['anything.com', '*.com'],
      ['a.anything.co.uk', '**.co.uk'],
      ['api.localhost', '*.localhost'],
      ['myapp.local', '*.local'],
      ['myapp.test', '*.test'],
      ['api.internal', '*.internal'],
      ['a.b.localhost', '**.localhost'],
    ])('%p matches %p', (host, pattern) => {
      expect(matchesHostPattern(host, pattern)).toBe(true);
    });

    test('still by whole labels, and not the tail itself', () => {
      expect(matchesHostPattern('internal', '*.internal')).toBe(false);
      expect(matchesHostPattern('a.b.internal', '*.internal')).toBe(false);
      expect(matchesHostPattern('apiinternal', '*.internal')).toBe(false);
      expect(matchesHostPattern('co.uk', '**.co.uk')).toBe(false);
    });
  });

  test('a wildcard matches a host with a hyphen at a label edge, as the URL parser reads it', async () => {
    // DNS refuses the edge hyphen, the URL parser does not, and a request goes there.
    expect(matchesHostPattern('-edge.example.com', '*.example.com')).toBe(true);
    expect(matchesHostPattern('a.edge-.example.com', '**.example.com')).toBe(
      true,
    );
    // An IDN label whose Unicode form starts with a hyphen, as the parser encodes it.
    expect(matchesHostPattern('-ñ.example.com', '*.example.com')).toBe(true);
    expect(matchesHostPattern('-edge.example.com.', '*.example.com')).toBe(
      true,
    );
    // Still label by label: not another site's, nor more than one label for `*`.
    expect(matchesHostPattern('-edge.example.org', '*.example.com')).toBe(
      false,
    );
    expect(matchesHostPattern('a.-edge.example.com', '*.example.com')).toBe(
      false,
    );
    expect(matchesHostPattern('-edge.example.com', 'example.com')).toBe(false);

    const adapter = new MockAdapter();
    adapter.routes.get('/x', () => ({ status: 200 }));
    const client = new HTTPClient({ adapter });
    const seen: string[] = [];
    client.addRequestInterceptor(
      (request) => {
        seen.push(request.requestURL);
        return request;
      },
      { hosts: ['*.example.com'] },
    );

    await client.get('https://-edge.example.com/x').send();

    expect(seen).toEqual(['https://-edge.example.com/x']);
  });
});

describe('matchesFilter', () => {
  test('returns true when no filter fields are set', () => {
    expect(matchesFilter({}, { status: 200, method: 'GET' }, 'request')).toBe(
      true,
    );
  });

  test('hosts — a wildcard does not reach a host under a public suffix beneath its tail', () => {
    // `os.hedmark.no` is a public suffix; `hedmark.no` is not.
    for (const hosts of [['*.hedmark.no'], ['**.hedmark.no']]) {
      for (const requestURL of [
        'https://os.hedmark.no/x',
        'https://evil.os.hedmark.no/x',
        // A label with a hyphen at an edge, which the URL parser reads.
        'https://evil-.os.hedmark.no/x',
      ]) {
        expect(matchesFilter({ hosts }, { requestURL }, 'request')).toBe(false);
      }
      expect(
        matchesFilter(
          { hosts },
          { requestURL: 'https://api.hedmark.no/x' },
          'request',
        ),
      ).toBe(true);
    }
  });

  test('statusCodes — matches included status', () => {
    expect(
      matchesFilter({ statusCodes: [401, 403] }, { status: 401 }, 'request'),
    ).toBe(true);
  });

  test('statusCodes — rejects excluded status', () => {
    expect(
      matchesFilter({ statusCodes: [401] }, { status: 200 }, 'request'),
    ).toBe(false);
  });

  test('statusCodes — skipped when context.status is absent', () => {
    expect(matchesFilter({ statusCodes: [401] }, {}, 'request')).toBe(true);
  });

  test('methods — matches included method', () => {
    expect(
      matchesFilter(
        { methods: ['POST', 'PUT'] },
        { method: 'POST' },
        'request',
      ),
    ).toBe(true);
  });

  test('methods — rejects excluded method', () => {
    expect(
      matchesFilter({ methods: ['POST'] }, { method: 'GET' }, 'request'),
    ).toBe(false);
  });

  test('methods — matches nothing without a method', () => {
    expect(matchesFilter({ methods: ['POST'] }, {}, 'response')).toBe(false);
  });

  test('contentTypes — matches included parsed content type', () => {
    expect(
      matchesFilter(
        { contentTypes: ['json'] },
        { contentType: 'json' },
        'response',
      ),
    ).toBe(true);
  });

  test('contentTypes — rejects non-matching parsed content type', () => {
    expect(
      matchesFilter(
        { contentTypes: ['text'] },
        { contentType: 'json' },
        'response',
      ),
    ).toBe(false);
  });

  test('contentTypeHeaders — matches exact MIME type ignoring params', () => {
    expect(
      matchesFilter(
        { contentTypeHeaders: ['application/json'] },
        { contentTypeHeader: 'application/json; charset=utf-8' },
        'response',
      ),
    ).toBe(true);
  });

  test('contentTypeHeaders — matches wildcard subtype pattern', () => {
    expect(
      matchesFilter(
        { contentTypeHeaders: ['image/*'] },
        { contentTypeHeader: 'image/png' },
        'response',
      ),
    ).toBe(true);
  });

  test('contentTypeHeaders — rejects non-matching MIME type', () => {
    expect(
      matchesFilter(
        { contentTypeHeaders: ['video/mp4'] },
        { contentTypeHeader: 'image/png' },
        'response',
      ),
    ).toBe(false);
  });

  test('hosts — matches exact hostname', () => {
    expect(
      matchesFilter(
        { hosts: ['api.example.com'] },
        { requestURL: 'https://api.example.com/path' },
        'request',
      ),
    ).toBe(true);
  });

  test('hosts — rejects non-matching hostname', () => {
    expect(
      matchesFilter(
        { hosts: ['api.example.com'] },
        { requestURL: 'https://other.com/path' },
        'request',
      ),
    ).toBe(false);
  });

  test('hosts — matches nothing without a URL', () => {
    expect(matchesFilter({ hosts: ['api.example.com'] }, {}, 'response')).toBe(
      false,
    );
  });

  test('hosts — wildcard matches subdomain', () => {
    expect(
      matchesFilter(
        { hosts: ['*.example.com'] },
        { requestURL: 'https://api.example.com/path' },
        'request',
      ),
    ).toBe(true);
  });

  test('schemes — matches https', () => {
    expect(
      matchesFilter(
        { schemes: ['https'] },
        { requestURL: 'https://api.example.com/path' },
        'request',
      ),
    ).toBe(true);
  });

  test('schemes — rejects wrong scheme', () => {
    expect(
      matchesFilter(
        { schemes: ['https'] },
        { requestURL: 'http://api.example.com/path' },
        'request',
      ),
    ).toBe(false);
  });

  test('schemes — matches http', () => {
    expect(
      matchesFilter(
        { schemes: ['http'] },
        { requestURL: 'http://api.example.com/path' },
        'request',
      ),
    ).toBe(true);
  });

  test('schemes — matches nothing without a URL', () => {
    expect(matchesFilter({ schemes: ['https'] }, {}, 'response')).toBe(false);
  });

  test('schemes — non-absolute requestURL is a non-match (no throw)', () => {
    expect(
      matchesFilter(
        { schemes: ['https'] },
        { requestURL: '/api/users' },
        'request',
      ),
    ).toBe(false);
  });

  test('schemes — AND with hosts both matching', () => {
    expect(
      matchesFilter(
        { schemes: ['https'], hosts: ['*.example.com'] },
        { requestURL: 'https://api.example.com/path' },
        'request',
      ),
    ).toBe(true);
  });

  test('schemes — AND with hosts, scheme mismatch fails', () => {
    expect(
      matchesFilter(
        { schemes: ['https'], hosts: ['*.example.com'] },
        { requestURL: 'http://api.example.com/path' },
        'request',
      ),
    ).toBe(false);
  });

  test('bodyContainsKeys — matches when key present at top level', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['error'] },
        { body: { error: 'bad', code: 42 } },
        'response',
      ),
    ).toBe(true);
  });

  test('bodyContainsKeys — rejects when key absent', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['error'] },
        { body: { ok: true } },
        'response',
      ),
    ).toBe(false);
  });

  test('bodyContainsKeys — returns false when body is absent', () => {
    expect(matchesFilter({ bodyContainsKeys: ['error'] }, {}, 'response')).toBe(
      false,
    );
  });

  test('bodyContainsKeys — returns false when body is a root array', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['error'] },
        { body: ['a', 'b'] },
        'response',
      ),
    ).toBe(false);
  });

  test('bodyContainsKeys — returns false when body is a string', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['error'] },
        { body: 'hello' },
        'response',
      ),
    ).toBe(false);
  });

  test('bodyContainsKeys — matches key whose value is an array', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['results'] },
        { body: { results: [1, 2, 3] } },
        'response',
      ),
    ).toBe(true);
  });

  test('bodyContainsKeys — traverses dot paths into nested objects', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['data.foo'] },
        { body: { data: { foo: 1 } } },
        'response',
      ),
    ).toBe(true);
  });

  test('bodyContainsKeys — matches dot path key whose value is an array', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['data.results'] },
        { body: { data: { results: [] } } },
        'response',
      ),
    ).toBe(true);
  });

  test('bodyContainsKeys — returns false when dot path segment is missing', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['data.bar'] },
        { body: { data: { foo: 1 } } },
        'response',
      ),
    ).toBe(false);
  });

  test('bodyContainsKeys — returns false when an intermediate dot path segment is an array', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['data.0.name'] },
        { body: { data: [{ name: 'x' }] } },
        'response',
      ),
    ).toBe(false);
  });

  test('bodyContainsKeys — skipped entirely for kind error', () => {
    expect(
      matchesFilter(
        { bodyContainsKeys: ['error'] },
        { body: { error: 'bad' } },
        'error',
      ),
    ).toBe(true);
  });

  test('all fields must match — fails when one does not', () => {
    expect(
      matchesFilter(
        { statusCodes: [200], methods: ['POST'] },
        { status: 200, method: 'GET' },
        'request',
      ),
    ).toBe(false);
  });

  test('all fields must match — passes when all match', () => {
    expect(
      matchesFilter(
        { statusCodes: [200], methods: ['GET'] },
        { status: 200, method: 'GET' },
        'request',
      ),
    ).toBe(true);
  });
});

describe('matchesFilterPhase', () => {
  test('omitted phases do not gate matching', () => {
    expect(matchesFilterPhase(undefined, 'initial')).toBe(true);
    expect(matchesFilterPhase(undefined, 'retry')).toBe(true);
    expect(matchesFilterPhase(undefined, 'redirect')).toBe(true);
  });

  test('list is OR: match if current event type is included', () => {
    expect(matchesFilterPhase(['retry', 'redirect'], 'initial')).toBe(false);
    expect(matchesFilterPhase(['retry', 'redirect'], 'retry')).toBe(true);
    expect(matchesFilterPhase(['retry', 'redirect'], 'redirect')).toBe(true);
  });
});

test.each([NaN, Infinity, -Infinity])(
  'rejects non-finite maxRedirects %s',
  (maxRedirects) => {
    expect(() =>
      assertSupportedAdapterRuntimeAndConfig(
        { followRedirects: true, maxRedirects },
        'node',
        false,
      ),
    ).toThrow();
  },
);

test('serializeBody refuses a body whose prototype answers differently once it has passed the check', () => {
  let looks = 0;
  // A plain object to `assertSupportedRequestBody`'s two looks, then not one.
  const body = new Proxy(
    {},
    {
      getPrototypeOf: () =>
        ++looks <= 2 ? Object.prototype : Object.create(Object.prototype),
    },
  );

  expect(() => serializeBody(body)).toThrow(
    'Unsupported request body type. Supported types: string, Uint8Array, FormData, plain object, array, null, and undefined.',
  );
  expect(looks).toBe(4);
});

describe('locationText', () => {
  test('reads a header value a character per byte as the UTF-8 it was sent as', () => {
    // `/café?q=é` as a runtime hands raw UTF-8 header bytes over.
    expect(locationText('/caf\u00c3\u00a9?q=\u00c3\u00a9')).toBe('/café?q=é');
  });

  test('a runtime without a TextDecoder that takes these options keeps the value as it came', () => {
    const original = globalThis.TextDecoder;
    const value = '/caf\u00c3\u00a9';

    try {
      Reflect.deleteProperty(globalThis, 'TextDecoder');
      expect(locationText(value)).toBe(value);
      // As fast-text-encoding, the polyfill React Native apps use, refuses `fatal`.
      globalThis.TextDecoder = class {
        constructor() {
          throw new RangeError('the fatal option is unsupported');
        }
      } as unknown as typeof TextDecoder;
      expect(locationText(value)).toBe(value);
    } finally {
      globalThis.TextDecoder = original;
    }
  });

  test('keeps ASCII, text already decoded, and bytes that are not UTF-8 as they came', () => {
    expect(locationText('/plain?q=%C3%A9')).toBe('/plain?q=%C3%A9');
    expect(locationText('/日本')).toBe('/日本');
    // A BOM is kept: read as nothing, the value would resolve to the request's own URL.
    expect(locationText('\u00ef\u00bb\u00bf')).toBe('\ufeff');
    // A lone latin1 byte is no UTF-8 sequence.
    expect(locationText('/caf\u00e9')).toBe('/caf\u00e9');
  });
});

describe('redirect Location helpers', () => {
  test('firstNonEmptyValue skips values of HTTP whitespace alone', () => {
    expect(firstNonEmptyValue(['', ' \t', '/next', '/other'])).toBe('/next');
    expect(firstNonEmptyValue(['', ' '])).toBeUndefined();
    expect(firstNonEmptyValue([])).toBeUndefined();
  });

  test('locationHeader reads the first Location, and one of whitespace alone as none', () => {
    expect(locationHeader({ location: '/next' })).toBe('/next');
    expect(locationHeader({ location: ['/a', '/b'] })).toBe('/a');
    expect(locationHeader({ location: ' \t ' })).toBeUndefined();
    expect(locationHeader({})).toBeUndefined();
  });

  test('decodeWireLocation reads a Location given a character per byte as UTF-8', () => {
    const headers: Record<string, string | string[]> = {
      location: '/caf\u00c3\u00a9',
    };
    decodeWireLocation(headers);
    expect(headers.location).toBe('/caf\u00e9');

    // Bytes that are not UTF-8 are kept as they came.
    const invalid: Record<string, string | string[]> = { location: '/\u00ff' };
    decodeWireLocation(invalid);
    expect(invalid.location).toBe('/\u00ff');
  });

  test.each([
    ['/next', 'https://a.test/start#sec', 'https://a.test/next#sec'],
    ['/next#own', 'https://a.test/start#sec', 'https://a.test/next#own'],
    ['/next#', 'https://a.test/start#sec', 'https://a.test/next#'],
    ['/next', 'https://a.test/start#', 'https://a.test/next#'],
    ['next', 'https://a.test/dir/start', 'https://a.test/dir/next'],
    ['//b.test/x', 'https://a.test/start', 'https://b.test/x'],
  ])(
    'resolveRedirectLocation(%j) answered for %s is %s',
    (location, base, expected) => {
      expect(resolveRedirectLocation(location, base).href).toBe(expected);
    },
  );

  test('resolveRedirectLocation with no base resolves only an absolute Location', () => {
    expect(resolveRedirectLocation('https://b.test/x', undefined).href).toBe(
      'https://b.test/x',
    );
    expect(() => resolveRedirectLocation('/next', undefined)).toThrow();
  });

  test("detectedRedirectTarget does not copy the request URL's userinfo into the target", () => {
    expect(detectedRedirectTarget('/next', 'https://u:p@a.test/start')).toBe(
      'https://a.test/next',
    );
    // The server's own userinfo is kept only on the request's origin.
    expect(
      detectedRedirectTarget(
        'https://s:t@a.test/next',
        'https://u:p@a.test/start',
      ),
    ).toBe('https://s:t@a.test/next');
    expect(
      detectedRedirectTarget('https://s:t@b.test/next', 'https://a.test/start'),
    ).toBe('https://b.test/next');
    expect(detectedRedirectTarget('http://[::1:]/x', 'https://a.test/')).toBe(
      undefined,
    );
  });

  test.each([
    ['a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT', false],
    ['a=1, b=2', true],
    ['a=1; Path=/x,y=z', true],
    // A nameless cookie joined after a Secure one would hide its Secure and give it
    // the second cookie's Path.
    ['a=1; Secure, flag; Path=/', true],
    ['a=1; Path=/x,y', true],
    ['a=1; Expires=Wednesday, 21-Oct-15 07:28:00 GMT; Path=/', false],
    ['a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT, flag; Path=/', true],
    ['a=1; Secure; Expires=Wed, flag; Path=/', true],
    ['a=x,y', true],
    // Only a date as servers write one is passed over.
    ['a=1; Secure; Expires=Wed, 1x=2; Path=/', true],
    ['a=1; Secure; Expires=Abc, 1x=2; Path=/', true],
    ['a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT 1x=2; Path=/', true],
    ['a=1; expires=sun, 06 nov 1994 08:49:37 gmt', false],
  ])('isAmbiguousSetCookieLine(%j) is %p', (line, isAmbiguous) => {
    expect(isAmbiguousSetCookieLine(line)).toBe(isAmbiguous);
  });
});

test.each([
  [
    'a null prototype',
    () =>
      Object.assign(Object.create(null) as object, {
        constructor: { isBuffer: () => true },
      }),
  ],
  [
    'a Symbol.toPrimitive beside a throwing toString getter',
    () => {
      let reads = 0;
      return Object.defineProperties(
        {},
        {
          constructor: { value: { isBuffer: () => true }, enumerable: true },
          toString: {
            get() {
              throw new Error('not read');
            },
          },
          [Symbol.toPrimitive]: {
            get() {
              reads += 1;
              // A third read would answer differently, so reading it more than `qs`
              // does changes the text.
              return reads % 2 === 1 ? () => 'hook' : () => 'other';
            },
          },
        },
      );
    },
  ],
  [
    'an array holding a null-prototype record',
    () =>
      Object.assign([Object.create(null) as object], {
        constructor: { isBuffer: () => true },
      }),
  ],
  [
    'an empty Buffer whose Symbol.toPrimitive answers differently on each read',
    () => {
      let reads = 0;
      return Object.defineProperty(Buffer.alloc(0), Symbol.toPrimitive, {
        get() {
          reads += 1;
          const text = `read${String(reads)}`;
          return () => text;
        },
      });
    },
  ],
  [
    'a valueOf to a primitive',
    () =>
      Object.assign(Object.create(null) as object, {
        constructor: { isBuffer: () => true },
        valueOf: () => 7,
      }),
  ],
])(
  'a buffer-like param value on %s is written as qs writes it',
  (_label, make) => {
    const expected = qs.stringify({ item: make() });

    expect(buildURL(undefined, 'https://a.test/x', { item: make() })).toBe(
      `https://a.test/x?${expected}`,
    );
  },
);

test('a buffer-like array a nested getter answers is bounded by the params depth limit', () => {
  class Deep extends Array {
    public static isBuffer(): boolean {
      return true;
    }
  }
  let nested: unknown[] = [];
  for (let level = 0; level < 1100; level++) {
    nested = [nested];
  }
  const value = Deep.from(nested);
  const params = {
    get item() {
      return value;
    },
  };

  expect(() => buildURL(undefined, 'https://a.test/x', params)).toThrow(
    RangeError,
  );
});

describe('isSlashlessWebURL', () => {
  test('reads the characters the URL parser keeps, however many tabs and line breaks sit among them', () => {
    const tabs = '\t'.repeat(64);
    expect(isSlashlessWebURL(`https:${tabs}//example.com/`)).toBe(false);
    expect(isSlashlessWebURL(`ht${tabs}tps:/example.com/`)).toBe(true);
    expect(isSlashlessWebURL(' https:\\\\example.com/')).toBe(false);
    expect(isSlashlessWebURL('http:host')).toBe(true);
    expect(isSlashlessWebURL('/path')).toBe(false);
  });
});
