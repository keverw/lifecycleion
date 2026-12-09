import vm from 'node:vm';
import {
  describe,
  test,
  expect,
  beforeEach,
  afterEach,
  setSystemTime,
  spyOn,
} from 'bun:test';
import * as tr46Module from 'tr46';
import { CookieJar } from './cookie-jar';
import type { Cookie } from './cookie-jar';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_31 = 31 * DAY_MS;

afterEach(() => {
  setSystemTime();
});

/**
 * Lets a stored cookie run out: stores it again with a one-second lifetime and moves the
 * clock past it, as the jar stores no cookie that is already expired. The `afterEach`
 * above puts the clock back.
 */
function expireStored(jar: CookieJar, name: string): void {
  const cookie = jar.getAllCookies().find((stored) => stored.name === name);

  if (cookie === undefined) {
    throw new Error(`expected the cookie ${name} to be stored`);
  }

  const now = Date.now();
  jar.setCookie({ ...cookie, maxAge: 1, createdAt: now });
  setSystemTime(new Date(now + 2000));
}

test.each([
  'my_app.example.com',
  'ab--cd.example.com',
  'foo--bar.example.com',
  'xn--mnchen-3ya.de',
])('preserves cookie scopes and deletion for URL hostname %s', (host) => {
  const jar = new CookieJar();
  const url = `https://${host}/`;
  jar.parseSetCookieHeader('session=host; Path=/', url);
  expect(jar.getCookieHeaderString(url)).toBe('session=host');
  expect(jar.getCookieHeaderString(`https://sub.${host}/`)).toBe('');
  jar.parseSetCookieHeader('session=; Path=/; Max-Age=0', url);
  expect(jar.getCookieHeaderString(url)).toBe('');
  jar.parseSetCookieHeader(`scoped=domain; Domain=${host}; Path=/`, url);
  expect(jar.getCookieHeaderString(`https://sub.${host}/`)).toBe(
    'scoped=domain',
  );
  expect(jar.getCookieHeaderString(`https://other${host}/`)).toBe('');
  jar.parseSetCookieHeader(`scoped=; Domain=${host}; Path=/; Max-Age=0`, url);
  expect(jar.getAllCookies()).toEqual([]);
});

test.each(['example.com.', '[::1]', '[2001:db8::1]'])(
  'deletes host-only cookies using their canonical identity on %s',
  (host) => {
    for (const expiry of [
      'Max-Age=0',
      'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ]) {
      const jar = new CookieJar();
      const url = `https://${host}/`;
      jar.parseSetCookieHeader('session=secret; Path=/', url);
      expect(jar.getCookieHeaderString(url)).toBe('session=secret');
      jar.parseSetCookieHeader(`session=; Path=/; ${expiry}`, url);
      expect(jar.getCookieHeaderString(url)).toBe('');
      expect(jar.getAllCookies()).toEqual([]);
    }
  },
);

describe('CookieJar', () => {
  let jar: CookieJar;

  beforeEach(() => {
    jar = new CookieJar();
  });

  test('ignores a Set-Cookie whose Domain is not ASCII (RFC 6265bis)', () => {
    for (const domain of ['münchen.de', '.MÜNCHEN.de', 'm\u00fcnchen.de']) {
      jar.parseSetCookieHeader(
        `session=x; Domain=${domain}; Path=/`,
        'https://www.xn--mnchen-3ya.de/',
      );
    }
    expect(jar.getAllCookies()).toEqual([]);
  });

  test.each(['xn--mnchen-3ya.de', '.XN--MNCHEN-3YA.de'])(
    'canonicalizes IDN Domain=%s',
    (domain) => {
      jar.parseSetCookieHeader(
        `session=x; Domain=${domain}; Path=/`,
        'https://münchen.de/',
      );
      expect(jar.getAllCookies()[0]?.domain).toBe('xn--mnchen-3ya.de');
      for (const host of [
        'münchen.de',
        'xn--mnchen-3ya.de',
        'sub.xn--mnchen-3ya.de',
      ]) {
        expect(jar.getCookieHeaderString(`https://${host}/`)).toBe('session=x');
      }
      expect(jar.getCookieHeaderString('https://other.de/')).toBe('');
    },
  );

  test('canonicalizes programmatic and restored IDN cookies', () => {
    expect(
      jar.setCookie({ name: 'id', value: '1', domain: 'münchen.de' }),
    ).toBe(true);
    expect(jar.getCookieHeaderString('https://xn--mnchen-3ya.de/')).toBe(
      'id=1',
    );
    jar.fromJSON({
      cookies: [
        { name: 'id', value: '2', domain: 'münchen.de', createdAt: Date.now() },
      ],
    });
    expect(jar.getCookieHeaderString('https://xn--mnchen-3ya.de/')).toBe(
      'id=2',
    );
  });

  test.each(['hostname', 'domain'] as const)(
    'canonicalizes an IDN host when clearing by %s',
    (scope) => {
      expect(
        jar.setCookie({ name: 'id', value: '1', domain: 'münchen.de' }),
      ).toBe(true);
      expect(jar.clear('münchen.de', scope)).toBe(1);
      expect(jar.getAllCookies()).toEqual([]);
    },
  );

  test.each(['münchen..de', 'münchen.de/path', 'xn--.de', 'münchen.de..'])(
    'rejects invalid IDN scope %s',
    (domain) => {
      expect(jar.setCookie({ name: 'id', value: '1', domain })).toBe(false);
      jar.parseSetCookieHeader(`id=1; Domain=${domain}`, 'https://münchen.de/');
      expect(jar.getAllCookies()).toEqual([]);
    },
  );

  describe('fromJSON cookie list', () => {
    test('reads its cookies by `in`, not one `Object.hasOwn` per cookie', () => {
      const source = new CookieJar();
      source.setCookie({ name: 'a', value: '1', domain: 'example.com' });
      source.setCookie({ name: 'b', value: '2', domain: 'example.com' });
      const data = source.toJSON();
      let ownChecks = 0;

      jar.fromJSON({
        ...data,
        cookies: new Proxy(data.cookies, {
          getOwnPropertyDescriptor: (target, key) => {
            ownChecks++;
            return Reflect.getOwnPropertyDescriptor(target, key);
          },
        }),
      });

      expect(ownChecks).toBe(0);
      expect(jar.getAllCookies().map((cookie) => cookie.name)).toEqual([
        'a',
        'b',
      ]);
    });

    test("reads its own cookies whatever a Proxy's has trap answers", () => {
      const source = new CookieJar();
      source.setCookie({ name: 'id', value: '1', domain: 'example.com' });
      const data = source.toJSON();

      jar.fromJSON({
        ...data,
        cookies: new Proxy(data.cookies, { has: () => false }),
      });

      expect(jar.getAllCookies().map((cookie) => cookie.name)).toEqual(['id']);
    });

    test('refuses a hole its prototype fills, as no cookie', () => {
      const cookies: unknown[] = [];
      cookies.length = 1;
      Object.setPrototypeOf(
        cookies,
        Object.assign(Object.create(Array.prototype), {
          0: {
            name: 'inh',
            value: '1',
            domain: 'example.com',
            createdAt: Date.now(),
          },
        }),
      );

      expect(() => jar.fromJSON({ cookies } as never)).toThrow(
        new TypeError('CookieJar.fromJSON: data.cookies[0] is not a cookie'),
      );
    });

    test('refuses a length an array cannot have', () => {
      const cookies = new Proxy([], {
        get: (target, key, receiver) =>
          key === 'length' ? Infinity : Reflect.get(target, key, receiver),
      });

      expect(() => jar.fromJSON({ cookies })).toThrow(
        new TypeError('CookieJar.fromJSON: data.cookies has no array length'),
      );
    });
    test('skips a SameSite=None cookie without Secure, as a Set-Cookie would be refused', () => {
      jar.fromJSON({
        cookies: [
          {
            name: 'loose',
            value: '1',
            domain: 'example.com',
            path: '/',
            sameSite: 'None',
            createdAt: Date.now(),
          },
          {
            name: 'tight',
            value: '1',
            domain: 'example.com',
            path: '/',
            sameSite: 'None',
            secure: true,
            createdAt: Date.now(),
          },
        ],
      } as never);

      expect(
        jar.getCookiesFor('http://example.com/').map((cookie) => cookie.name),
      ).toEqual([]);
      expect(jar.getAllCookies().map((cookie) => cookie.name)).toEqual([
        'tight',
      ]);
      expect(
        jar.setCookie({
          name: 'loose',
          value: '1',
          domain: 'example.com',
          sameSite: 'None',
        }),
      ).toBe(false);
    });
  });

  describe('setCookie validation', () => {
    test('returns true for valid hostname', () => {
      expect(
        jar.setCookie({
          name: 'a',
          value: '1',
          domain: 'example.com',
          path: '/',
          createdAt: Date.now(),
        }),
      ).toBe(true);
    });

    test('returns true for localhost', () => {
      expect(
        jar.setCookie({
          name: 'a',
          value: '1',
          domain: 'localhost',
          path: '/',
          createdAt: Date.now(),
        }),
      ).toBe(true);
    });

    test('returns true for IPv4', () => {
      expect(
        jar.setCookie({
          name: 'a',
          value: '1',
          domain: '127.0.0.1',
          path: '/',
          createdAt: Date.now(),
        }),
      ).toBe(true);
    });

    test('returns true for bracketed IPv6', () => {
      expect(
        jar.setCookie({
          name: 'a',
          value: '1',
          domain: '[::1]',
          path: '/',
          createdAt: Date.now(),
        }),
      ).toBe(true);
    });

    test('returns true for unbracketed IPv6', () => {
      expect(
        jar.setCookie({
          name: 'a',
          value: '1',
          domain: '::1',
          path: '/',
          createdAt: Date.now(),
        }),
      ).toBe(true);
    });

    test('returns false for an IPv6 form with a stray trailing colon', () => {
      // Bun's URL parser takes `::1:`; it is no address, so it scopes no cookie to `::1`.
      expect(
        jar.setCookie({
          name: 'a',
          value: '1',
          domain: '[::1:]',
          path: '/',
          createdAt: Date.now(),
        }),
      ).toBe(false);
      expect(jar.getAllCookies()).toEqual([]);
    });

    test('a URL whose bracketed host is no address neither reads nor sets cookies', () => {
      // Bun's URL parser reads `http://[::1:]/` as `http://[::1]/`; Node's refuses it.
      jar.setCookie({
        name: 'sid',
        value: 'x',
        domain: '[::1]',
        path: '/',
        secure: true,
        createdAt: Date.now(),
      });

      for (const url of [
        'http://[::1:]/',
        'https://[::1:]:8443/a',
        'http:[::1:]/',
        'http://u@[::1:]/',
      ]) {
        expect(jar.getCookiesFor(url)).toEqual([]);
        expect(jar.getCookieHeaderString(url)).toBe('');
      }

      // A JavaScript caller's `String` object is read as its text.
      expect(
        // eslint-disable-next-line unicorn/new-for-builtins
        jar.getCookiesFor(new String('http://[::1:]/') as unknown as string),
      ).toEqual([]);

      jar.parseSetCookieHeader('planted=1; Path=/', 'http://[::1:]/');
      expect(jar.getAllCookies().map((cookie) => cookie.name)).toEqual(['sid']);
      expect(
        jar.getCookiesFor('http://[::1]/').map((cookie) => cookie.name),
      ).toEqual(['sid']);
    });

    test('bracketed and unbracketed IPv6 match the same URL host', () => {
      jar.setCookie({
        name: 'sid',
        value: 'x',
        domain: '[::1]',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'bare',
        value: 'y',
        domain: '::1',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.getCookieFor('sid', 'http://[::1]/')?.value).toBe('x');
      expect(jar.getCookieFor('bare', 'http://[::1]/')?.value).toBe('y');
      expect(jar.getCookieFor('bare', 'http://[0:0::1]/')?.value).toBe('y');
    });

    test('refuses a domain that closes the IPv6 bracket itself or holds a tab', () => {
      for (const domain of [
        '::1]/x@[::2',
        '[::1]/x@[::2]',
        '[::\t1]',
        '::\t1',
        '[::1]:80',
      ]) {
        expect(
          jar.setCookie({
            name: 'a',
            value: 'b',
            domain,
            path: '/',
            createdAt: Date.now(),
          }),
        ).toBe(false);
      }

      expect(jar.getCookieHeaderString('http://[::1]/')).toBe('');
      expect(jar.getCookieHeaderString('http://[::2]/')).toBe('');

      jar.setCookie({
        name: 'kept',
        value: '1',
        domain: '::1',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.clear('::1]/x@[::2', 'hostname')).toBe(0);
      expect(jar.clear('[::\t1]', 'domain')).toBe(0);
      expect(jar.getCookieHeaderString('http://[::1]/')).toBe('kept=1');
    });

    test('returns true for .test TLD', () => {
      expect(
        jar.setCookie({
          name: 'a',
          value: '1',
          domain: 'myapp.test',
          path: '/',
          createdAt: Date.now(),
        }),
      ).toBe(true);
    });

    test('injects createdAt when omitted so maxAge expiry still works', () => {
      const originalNow = Date.now;

      try {
        Date.now = () => 1_000;

        jar.setCookie({
          name: 'sid',
          value: 'abc',
          domain: 'example.com',
          path: '/',
          maxAge: 1,
        });

        expect(jar.getAllCookies()[0]?.createdAt).toBe(1_000);

        Date.now = () => 2_500;

        expect(jar.getCookieFor('sid', 'https://example.com')).toBeUndefined();
      } finally {
        Date.now = originalNow;
      }
    });

    test('treats createdAt: undefined the same as omitted input', () => {
      const originalNow = Date.now;

      try {
        Date.now = () => 2_000;

        jar.setCookie({
          name: 'sid',
          value: 'abc',
          domain: 'example.com',
          path: '/',
          maxAge: 1,
          createdAt: undefined,
        });

        expect(jar.getAllCookies()[0]?.createdAt).toBe(2_000);

        Date.now = () => 3_500;

        expect(jar.getCookieFor('sid', 'https://example.com')).toBeUndefined();
      } finally {
        Date.now = originalNow;
      }
    });

    test('preserves an explicit createdAt value', () => {
      jar.setCookie({
        name: 'sid',
        value: 'abc',
        domain: 'example.com',
        path: '/',
        createdAt: 123,
      });

      expect(jar.getAllCookies()[0]?.createdAt).toBe(123);
    });

    test('returns false and does not store for empty domain', () => {
      const isCookieStored = jar.setCookie({
        name: 'a',
        value: '1',
        domain: '',
        path: '/',
        createdAt: Date.now(),
      });
      expect(isCookieStored).toBe(false);
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('returns false and does not store for missing domain', () => {
      const isCookieStored = jar.setCookie({
        name: 'a',
        value: '1',
        path: '/',
        createdAt: Date.now(),
      });
      expect(isCookieStored).toBe(false);
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('returns false instead of throwing for a non-string domain', () => {
      expect(
        jar.setCookie({
          name: 'a',
          value: '1',
          domain: 123,
          path: '/',
          createdAt: Date.now(),
        } as unknown as Parameters<CookieJar['setCookie']>[0]),
      ).toBe(false);
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('returns false for an expiry that cannot be read', () => {
      // The programmatic path to the same immortal cookie `fromJSON` refuses: an
      // `Invalid Date` stored as `expires` compares `now` against `NaN` forever, and a
      // non-finite `maxAge` or `createdAt` does the same through the other branch.
      const base = { name: 'session', value: 'secret', domain: 'example.com' };

      expect(jar.setCookie({ ...base, expires: new Date('nope') })).toBe(false);
      expect(jar.setCookie({ ...base, maxAge: Number.NaN })).toBe(false);
      expect(jar.setCookie({ ...base, maxAge: Number.POSITIVE_INFINITY })).toBe(
        false,
      );
      expect(
        jar.setCookie({ ...base, maxAge: 60, createdAt: Number.NaN }),
      ).toBe(false);
      expect(
        jar.setCookie({
          ...base,
          expires: 'soon' as unknown as Date,
        }),
      ).toBe(false);

      expect(jar.getAllCookies()).toHaveLength(0);
      expect(
        jar.getCookieFor('session', 'https://example.com'),
      ).toBeUndefined();

      expect(jar.setCookie({ ...base, maxAge: 60 })).toBe(true);
      expect(jar.getCookieFor('session', 'https://example.com')?.value).toBe(
        'secret',
      );
    });

    test('returns false for a name or value the Cookie header cannot carry as one pair', () => {
      // The header is `name=value` pairs joined by `; `, so a value holding `;` was sent
      // as two cookies, and a control character was a header injection. The Set-Cookie
      // parser splits on `;` first and cannot produce these; `setCookie` and a persisted
      // jar could.
      const base = { domain: 'example.com', path: '/' };

      expect(
        jar.setCookie({ ...base, name: 'sid', value: 'x; other=evil' }),
      ).toBe(false);
      expect(
        jar.setCookie({ ...base, name: 'sid', value: 'x\r\nX-Injected: 1' }),
      ).toBe(false);
      // A tab is header-safe, and RFC 6265bis keeps a cookie that carries one.
      expect(jar.setCookie({ ...base, name: 'sid', value: 'tab\there' })).toBe(
        true,
      );
      expect(jar.setCookie({ ...base, name: 'sid', value: 'bell\u0007' })).toBe(
        false,
      );
      // A nameless cookie is fine; a nameless one with nothing in it is not.
      expect(jar.setCookie({ ...base, name: '', value: 'x' })).toBe(true);
      expect(jar.setCookie({ ...base, name: '', value: '' })).toBe(false);
      expect(jar.setCookie({ ...base, name: 'a=b', value: 'x' })).toBe(false);
      expect(jar.setCookie({ ...base, name: 'a;b', value: 'x' })).toBe(false);
      // A space at a name's edge is trimmed off the name a server reads back.
      expect(jar.setCookie({ ...base, name: ' ab', value: 'x' })).toBe(false);
      expect(jar.setCookie({ ...base, name: 'ab\t', value: 'x' })).toBe(false);
      expect(jar.setCookie({ ...base, name: 'a\nb', value: 'x' })).toBe(false);
      expect(
        jar.setCookie({
          ...base,
          name: 42 as unknown as string,
          value: 'x',
        }),
      ).toBe(false);

      // Only the tab-carrying `sid` and the nameless `x` above were stored.
      expect(jar.getAllCookies()).toHaveLength(2);

      // What the header can carry: an empty value, and the characters RFC 6265 allows.
      expect(jar.setCookie({ ...base, name: 'empty', value: '' })).toBe(true);
      expect(
        jar.setCookie({ ...base, name: 'sid', value: 'a-b_c.d:e/f=g+h' }),
      ).toBe(true);
    });

    test.each([
      ['getAllCookies()', (j: CookieJar) => j.getAllCookies()],
      [
        'getCookiesFor()',
        (j: CookieJar) => j.getCookiesFor('https://app.example.com/admin'),
      ],
      [
        'getCookieFor()',
        (j: CookieJar) => [
          j.getCookieFor('sid', 'https://app.example.com/admin'),
        ],
      ],
      ['toJSON()', (j: CookieJar) => j.toJSON().cookies],
    ] as const)(
      '%s returns copies, so writing to one changes nothing in the jar',
      (_, read) => {
        const expires = Date.now() + 60_000;
        jar.setCookie({
          name: 'sid',
          value: 'secret',
          domain: 'app.example.com',
          hostOnly: true,
          path: '/admin',
          secure: true,
          expires: new Date(expires),
        });

        for (const cookie of read(jar)) {
          if (cookie === undefined) {
            throw new Error('expected the cookie to be read');
          }

          cookie.value = 'x; other=evil';
          cookie.secure = false;
          cookie.hostOnly = false;
          cookie.domain = 'example.com';
          cookie.path = '/';
          cookie.expires?.setTime(0);
        }

        expect(jar.getCookieHeaderString('http://app.example.com/admin')).toBe(
          '',
        );
        expect(jar.getCookieHeaderString('https://other.example.com/')).toBe(
          '',
        );
        expect(jar.getCookieHeaderString('https://app.example.com/admin')).toBe(
          'sid=secret',
        );
        expect(jar.getAllCookies()).toEqual([
          {
            name: 'sid',
            value: 'secret',
            domain: 'app.example.com',
            hostOnly: true,
            path: '/admin',
            secure: true,
            expires: new Date(expires),
            createdAt: expect.any(Number) as number,
          },
        ]);
      },
    );

    test('setCookie() keeps its own copy of the cookie it is given', () => {
      const given = {
        name: 'sid',
        value: 'secret',
        domain: 'example.com',
        path: '/',
        expires: new Date(Date.now() + 60_000),
      };

      expect(jar.setCookie(given)).toBe(true);

      given.value = 'changed';
      given.expires.setTime(0);

      expect(jar.getCookieHeaderString('https://example.com/')).toBe(
        'sid=secret',
      );
    });

    test('getCookieHeaderString stays one pair per cookie', () => {
      const restored = jar.fromJSON({
        cookies: [
          {
            name: 'sid',
            value: 'x; other=evil',
            domain: 'example.com',
            path: '/',
            createdAt: Date.now(),
          },
          {
            name: 'ok',
            value: '1',
            domain: 'example.com',
            path: '/',
            createdAt: Date.now(),
          },
        ],
      });

      expect(restored).toBe(1);
      expect(jar.getCookieHeaderString('https://example.com/')).toBe('ok=1');
    });

    test('returns false and does not store for garbage domain', () => {
      const isCookieStored = jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'not a domain!!!',
        path: '/',
        createdAt: Date.now(),
      });
      expect(isCookieStored).toBe(false);
      expect(jar.getAllCookies()).toHaveLength(0);
    });
  });

  describe('setCookie / getCookieFor', () => {
    test('stores and retrieves a cookie', () => {
      jar.setCookie({
        name: 'session',
        value: 'abc123',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });

      const cookie = jar.getCookieFor('session', 'https://example.com');
      expect(cookie).toBeDefined();
      expect(cookie?.value).toBe('abc123');
    });

    test('updating a cookie replaces it', () => {
      const base = {
        name: 'token',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      };
      jar.setCookie({ ...base, value: 'first' });
      jar.setCookie({ ...base, value: 'second' });

      expect(jar.getAllCookies()).toHaveLength(1);
      expect(jar.getCookieFor('token', 'https://example.com')?.value).toBe(
        'second',
      );
    });

    test('normalizes domain casing so the same cookie key dedupes (RFC 6265 5.1.3)', () => {
      const base = {
        name: 'token',
        path: '/',
        createdAt: Date.now(),
      };

      jar.setCookie({ ...base, domain: 'Example.Com', value: 'first' });
      jar.setCookie({ ...base, domain: 'example.com', value: 'second' });

      expect(jar.getAllCookies()).toHaveLength(1);
      expect(jar.getCookieFor('token', 'https://example.com')?.value).toBe(
        'second',
      );
      expect(jar.getCookieFor('token', 'https://example.com')?.domain).toBe(
        'example.com',
      );
    });

    test('ignores a leading dot in a programmatically stored domain', () => {
      expect(
        jar.setCookie({
          name: 'session',
          value: 'abc',
          domain: '.Example.Com',
          path: '/',
          createdAt: Date.now(),
        }),
      ).toBe(true);

      expect(jar.getAllCookies()[0]?.domain).toBe('example.com');
      expect(jar.getCookieFor('session', 'https://example.com')?.value).toBe(
        'abc',
      );
      expect(
        jar.getCookieFor('session', 'https://www.example.com')?.value,
      ).toBe('abc');
    });

    test('normalizes leading dots before validating local and IP domains', () => {
      for (const [domain, url, storedDomain] of [
        ['.localhost', 'http://localhost', 'localhost'],
        ['.[::1]', 'http://[::1]', '::1'],
        ['.local', 'http://local', 'local'],
      ] as const) {
        const localJar = new CookieJar();

        expect(
          localJar.setCookie({
            name: 'session',
            value: 'abc',
            domain,
            path: '/',
            createdAt: Date.now(),
          }),
        ).toBe(true);
        expect(localJar.getAllCookies()[0]?.domain).toBe(storedDomain);
        expect(localJar.getCookieFor('session', url)?.value).toBe('abc');
      }
    });

    test('canonicalizes empty and relative programmatic paths to root', () => {
      for (const path of ['', 'api']) {
        const localJar = new CookieJar();

        expect(
          localJar.setCookie({
            name: 'session',
            value: 'abc',
            domain: 'example.com',
            path,
            createdAt: Date.now(),
          }),
        ).toBe(true);
        expect(localJar.getAllCookies()[0]?.path).toBe('/');
        expect(
          localJar.getCookieFor('session', 'https://example.com/anything')
            ?.value,
        ).toBe('abc');
      }
    });
  });

  describe('parseSetCookieHeader', () => {
    test('on an IP address, a cookie naming that address in Domain= is the one it sets without', () => {
      // Host-only, as browsers keep it: otherwise a session cookie set with
      // `Domain=127.0.0.1` would survive the same cookie refreshed or deleted without it,
      // and be sent first, ahead of the new value.
      for (const host of ['127.0.0.1', '10.0.0.5', '[::1]']) {
        const ipJar = new CookieJar();
        const url = `http://${host}/`;
        // Named as the URL writes the host, IPv6 brackets included, as browsers read it.
        const domain = host;

        ipJar.parseSetCookieHeader(`sid=one; Path=/; Domain=${domain}`, url);
        ipJar.parseSetCookieHeader('sid=two; Path=/', url);
        expect(ipJar.getCookieHeaderString(url)).toBe('sid=two');

        ipJar.parseSetCookieHeader(`sid=three; Path=/; Domain=${domain}`, url);
        expect(ipJar.getCookieHeaderString(url)).toBe('sid=three');

        ipJar.parseSetCookieHeader('sid=; Path=/; Max-Age=0', url);
        expect(ipJar.getCookieHeaderString(url)).toBe('');
      }
    });

    test('setCookie takes a __Host- cookie for a domain stored host-only, as a Set-Cookie from it is', () => {
      for (const domain of ['localhost', '127.0.0.1']) {
        const hostJar = new CookieJar();
        const url = `https://${domain}/`;

        expect(
          hostJar.setCookie({
            name: '__Host-sid',
            value: '1',
            domain,
            secure: true,
            path: '/',
          }),
        ).toBe(true);
        expect(hostJar.getCookieHeaderString(url)).toBe('__Host-sid=1');
      }
    });

    test('on an IP address, Domain= names only that address as the URL writes it', () => {
      const ipJar = new CookieJar();
      for (const [header, url] of [
        ['a=1; Domain=127.1', 'http://127.0.0.1/'],
        ['b=2; Domain=0x7f.0.0.1', 'http://127.0.0.1/'],
        ['c=3; Domain=::1', 'http://[::1]/'],
        ['d=4; Domain=0:0:0:0:0:0:0:1', 'http://[::1]/'],
      ]) {
        ipJar.parseSetCookieHeader(header, url);
      }
      expect(ipJar.getAllCookies()).toEqual([]);
    });

    test('a __Host- cookie may name the IP address it came from in Domain=', () => {
      const ipJar = new CookieJar();
      ipJar.parseSetCookieHeader(
        '__Host-s=1; Secure; Path=/; Domain=127.0.0.1',
        'https://127.0.0.1/',
      );
      expect(ipJar.getCookieHeaderString('https://127.0.0.1/')).toBe(
        '__Host-s=1',
      );
    });

    test("a domain cookie on an IP address saved by 0.1.0 is replaced by the address's own", () => {
      const ipJar = new CookieJar();
      const url = 'http://127.0.0.1/';
      ipJar.fromJSON({
        cookies: [
          {
            name: 'sid',
            value: 'old',
            domain: '127.0.0.1',
            path: '/',
            hostOnly: false,
            createdAt: Date.now(),
          },
        ],
      });
      ipJar.parseSetCookieHeader('sid=new; Path=/', url);
      expect(ipJar.getCookieHeaderString(url)).toBe('sid=new');
      ipJar.parseSetCookieHeader('sid=; Path=/; Max-Age=0', url);
      expect(ipJar.getCookieHeaderString(url)).toBe('');
    });

    test('a header that is not one string is refused as a TypeError', () => {
      // Node's `set-cookie` is an array of lines; `processResponseHeaders` reads one.
      expect(() =>
        jar.parseSetCookieHeader(['a=1'] as never, 'https://example.com'),
      ).toThrow(
        'CookieJar parseSetCookieHeader header must be a string (got an array)',
      );
      expect(() =>
        jar.parseSetCookieHeader(undefined as never, 'https://example.com'),
      ).toThrow(
        'CookieJar parseSetCookieHeader header must be a string (got undefined)',
      );
      expect(jar.getAllCookies()).toEqual([]);
    });

    test('a Set-Cookie value carrying CR or LF never reaches the wire', () => {
      // `setCookie` refuses a name or value with a line break; this is the server-fed
      // road onto the same check, which was only pinned from the programmatic side.
      jar.parseSetCookieHeader(
        'sid=evil\r\nInjected: 1',
        'https://example.com',
      );
      jar.parseSetCookieHeader(
        'ok=1; Path=/\r\nSet-Cookie: forged=1',
        'https://example.com',
      );

      for (const cookie of jar.getAllCookies()) {
        expect(cookie.name).not.toMatch(/[\r\n]/);
        expect(cookie.value).not.toMatch(/[\r\n]/);
      }

      expect(jar.getCookieHeaderString('https://example.com/')).not.toMatch(
        /[\r\n]/,
      );
      expect(jar.getCookieFor('forged', 'https://example.com')).toBeUndefined();
    });

    test('parses a basic Set-Cookie header', () => {
      jar.parseSetCookieHeader(
        'session=abc; Path=/; HttpOnly',
        'https://example.com',
      );
      const cookie = jar.getCookieFor('session', 'https://example.com');
      expect(cookie?.value).toBe('abc');
      expect(cookie?.httpOnly).toBe(true);
      expect(cookie?.path).toBe('/');
    });

    test('uses request hostname when domain not specified', () => {
      jar.parseSetCookieHeader('token=xyz; Path=/', 'https://api.example.com');
      const cookie = jar.getCookieFor('token', 'https://api.example.com');
      expect(cookie?.domain).toBe('api.example.com');
    });

    test('parses Max-Age', () => {
      jar.parseSetCookieHeader('tmp=val; Max-Age=3600', 'https://example.com');
      const cookie = jar.getCookieFor('tmp', 'https://example.com');
      expect(cookie?.maxAge).toBe(3600);
    });

    test('deletes cookie when Max-Age=0', () => {
      jar.parseSetCookieHeader('session=abc; Path=/', 'https://example.com');
      expect(jar.getCookieFor('session', 'https://example.com')).toBeDefined();

      jar.parseSetCookieHeader(
        'session=; Max-Age=0; Path=/',
        'https://example.com',
      );
      expect(
        jar.getCookieFor('session', 'https://example.com'),
      ).toBeUndefined();
    });

    test('parses Expires attribute', () => {
      // Within the 400-day lifetime cap, whole seconds as an HTTP-date carries them.
      const expires = new Date(
        Math.floor((Date.now() + 30 * 86_400_000) / 1000) * 1000,
      );
      jar.parseSetCookieHeader(
        `session=abc; Expires=${expires.toUTCString()}`,
        'https://example.com',
      );
      const cookie = jar.getCookieFor('session', 'https://example.com');
      expect(cookie?.expires).toBeInstanceOf(Date);
      expect(cookie?.expires?.getTime()).toBe(expires.getTime());
    });

    test('parses Secure and SameSite=Strict', () => {
      jar.parseSetCookieHeader(
        'auth=token; Secure; SameSite=Strict',
        'https://example.com',
      );
      const cookie = jar.getCookieFor('auth', 'https://example.com');
      expect(cookie?.secure).toBe(true);
      expect(cookie?.sameSite).toBe('Strict');
    });

    test('matches Secure and HttpOnly by attribute name when they have values', () => {
      jar.parseSetCookieHeader(
        'auth=token; Secure=true; HttpOnly=1',
        'https://example.com',
      );

      const cookie = jar.getCookieFor('auth', 'https://example.com');
      expect(cookie?.secure).toBe(true);
      expect(cookie?.httpOnly).toBe(true);
      expect(jar.getCookieFor('auth', 'http://example.com')).toBeUndefined();
    });

    test('parses SameSite=Lax', () => {
      jar.parseSetCookieHeader(
        'auth=token; SameSite=Lax',
        'https://example.com',
      );
      expect(jar.getCookieFor('auth', 'https://example.com')?.sameSite).toBe(
        'Lax',
      );
    });

    test('parses SameSite=None', () => {
      jar.parseSetCookieHeader(
        'auth=token; SameSite=None; Secure',
        'https://example.com',
      );
      expect(jar.getCookieFor('auth', 'https://example.com')?.sameSite).toBe(
        'None',
      );
    });

    test('RFC 6265 §5.1.4 — omits Path uses default-path from request URI (directory scope)', () => {
      jar.parseSetCookieHeader('sid=1', 'https://example.com/admin/settings');
      expect(
        jar.getCookieFor('sid', 'https://example.com/admin/settings')?.path,
      ).toBe('/admin');
      expect(
        jar.getCookieFor('sid', 'https://example.com/admin/other'),
      ).toBeDefined();
      expect(jar.getCookieFor('sid', 'https://example.com/')).toBeUndefined();
      expect(
        jar.getCookieFor('sid', 'https://example.com/other/page'),
      ).toBeUndefined();
    });

    test('RFC 6265 §5.1.4 — single path segment defaults to /', () => {
      jar.parseSetCookieHeader('sid=1', 'https://example.com/admin');
      expect(jar.getCookieFor('sid', 'https://example.com/admin')?.path).toBe(
        '/',
      );
      expect(jar.getCookieFor('sid', 'https://example.com/')).toBeDefined();
    });

    test('RFC 6265 §5.2.4 — a Path without a leading slash is ignored; default-path applies', () => {
      jar.parseSetCookieHeader(
        'sid=1; Path=foo',
        'https://example.com/app/page',
      );

      const stored = jar.getAllCookies();

      expect(stored).toHaveLength(1);
      expect(stored[0]?.path).toBe('/app');
      expect(jar.getCookieFor('sid', 'https://example.com/app/x')?.value).toBe(
        '1',
      );
    });

    test.each(['bad', ''])(
      'a trailing Path=%s replaces an earlier path with the request default',
      (lastPath) => {
        jar.parseSetCookieHeader(
          `sid=1; Path=/admin; Path=${lastPath}`,
          'https://example.com/app/page',
        );

        expect(jar.getCookieFor('sid', 'https://example.com/app/x')?.path).toBe(
          '/app',
        );
        expect(
          jar.getCookieFor('sid', 'https://example.com/admin'),
        ).toBeUndefined();
      },
    );

    test.each(['bad', ''])(
      'a trailing Path=%s deletes only the cookie at the request default path',
      (lastPath) => {
        jar.parseSetCookieHeader(
          'session=root; Path=/',
          'https://example.com/',
        );
        jar.parseSetCookieHeader(
          'session=admin; Path=/admin',
          'https://example.com/',
        );

        jar.parseSetCookieHeader(
          `session=; Path=/admin; Path=${lastPath}; Max-Age=0`,
          'https://example.com/logout',
        );

        expect(
          jar.getCookieFor('session', 'https://example.com/'),
        ).toBeUndefined();
        expect(jar.getAllCookies()).toMatchObject([
          { name: 'session', value: 'admin', path: '/admin' },
        ]);
      },
    );

    test('a valid trailing Path overrides an earlier invalid path', () => {
      jar.parseSetCookieHeader(
        'sid=1; Path=bad; Path=/admin',
        'https://example.com/app/page',
      );

      expect(jar.getCookieFor('sid', 'https://example.com/admin')?.path).toBe(
        '/admin',
      );
      expect(
        jar.getCookieFor('sid', 'https://example.com/app/x'),
      ).toBeUndefined();
    });

    test('RFC 6265 §5.2.2 — a Max-Age that is not digits is ignored', () => {
      // `parseInt` read a prefix: `60abc` was a minute and `1e9` was one second.
      jar.parseSetCookieHeader('a=1; Max-Age=60abc', 'https://example.com');
      jar.parseSetCookieHeader('b=1; Max-Age=1e9', 'https://example.com');
      jar.parseSetCookieHeader('c=1; Max-Age=', 'https://example.com');
      jar.parseSetCookieHeader('d=1; Max-Age=-', 'https://example.com');
      jar.parseSetCookieHeader('e=1; Max-Age=60', 'https://example.com');
      jar.parseSetCookieHeader('f=1; Max-Age=-5', 'https://example.com');

      const byName = new Map(jar.getAllCookies().map((c) => [c.name, c]));

      expect(byName.get('a')?.maxAge).toBeUndefined();
      expect(byName.get('b')?.maxAge).toBeUndefined();
      expect(byName.get('c')?.maxAge).toBeUndefined();
      expect(byName.get('d')?.maxAge).toBeUndefined();
      expect(byName.get('e')?.maxAge).toBe(60);
      // A negative Max-Age still deletes.
      expect(byName.has('f')).toBe(false);
      expect(jar.clearExpiredCookies()).toBe(0);
    });

    test('a Max-Age past what milliseconds can hold is capped, not refused', () => {
      jar.parseSetCookieHeader(
        `long=1; Max-Age=${'9'.repeat(40)}`,
        'https://example.com',
      );

      const stored = jar.getCookieFor('long', 'https://example.com');

      expect(stored).toBeDefined();
      expect(Number.isFinite(stored?.maxAge)).toBe(true);
      expect(jar.clearExpiredCookies()).toBe(0);
    });

    test('an expired Set-Cookie deletes its cookie even with a value setCookie would refuse', () => {
      for (const header of [
        'sid=日本; Max-Age=0',
        'sid=日本; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
      ]) {
        jar.parseSetCookieHeader('sid=1', 'https://example.com');
        jar.parseSetCookieHeader(header, 'https://example.com');

        expect(jar.getCookieFor('sid', 'https://example.com')).toBeUndefined();
      }
    });

    test('a Max-Age too long for a number still deletes when negative and stores when positive', () => {
      const digits = '9'.repeat(400);
      jar.parseSetCookieHeader('sid=1', 'https://example.com');
      jar.parseSetCookieHeader(
        `sid=2; Max-Age=-${digits}`,
        'https://example.com',
      );

      expect(jar.getCookieFor('sid', 'https://example.com')).toBeUndefined();

      jar.parseSetCookieHeader(
        `long=1; Max-Age=${digits}`,
        'https://example.com',
      );

      expect(jar.getCookieFor('long', 'https://example.com')?.value).toBe('1');
    });

    test('RFC 6265 §5.2 — empty Path= is ignored; default-path still applies', () => {
      jar.parseSetCookieHeader(
        'sid=1; Path=',
        'https://example.com/app/dashboard',
      );
      expect(jar.getCookieFor('sid', 'https://example.com/app/x')?.path).toBe(
        '/app',
      );
    });

    test('Max-Age=0 deletion matches RFC default-path when Path omitted', () => {
      jar.parseSetCookieHeader('session=abc', 'https://example.com/admin/page');
      expect(
        jar.getCookieFor('session', 'https://example.com/admin/x'),
      ).toBeDefined();

      jar.parseSetCookieHeader(
        'session=; Max-Age=0',
        'https://example.com/admin/page',
      );
      expect(
        jar.getCookieFor('session', 'https://example.com/admin/x'),
      ).toBeUndefined();
    });

    test('Expires in the past removes cookie immediately (no Max-Age)', () => {
      jar.parseSetCookieHeader('sid=1; Path=/', 'https://example.com');
      expect(jar.getCookieFor('sid', 'https://example.com')).toBeDefined();

      jar.parseSetCookieHeader(
        'sid=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/',
        'https://example.com',
      );
      expect(jar.getCookieFor('sid', 'https://example.com')).toBeUndefined();
      expect(jar.getStoredDomains()).toHaveLength(0);
    });

    test('Expires in the past does not store a new cookie', () => {
      jar.parseSetCookieHeader(
        'tmp=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/',
        'https://example.com',
      );
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('positive Max-Age overrides a past Expires (RFC 6265)', () => {
      jar.parseSetCookieHeader(
        'keep=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=3600; Path=/',
        'https://example.com',
      );
      expect(jar.getCookieFor('keep', 'https://example.com')?.value).toBe('1');
    });
  });

  describe('a Max-Age beside an Expires', () => {
    test.each([
      [
        'a past',
        'Wed, 21 Oct 2015 07:28:00 GMT',
        new Date('2015-10-21T07:28:00Z'),
      ],
      [
        'a later',
        'Wed, 21 Oct 2099 07:28:00 GMT',
        new Date('2099-10-21T07:28:00Z'),
      ],
    ])(
      'decides the lifetime, and %s expires is not stored beside it',
      (_label, expiresText, expiresDate) => {
        const url = 'https://example.com/a/';
        const parsed = new CookieJar();
        parsed.parseSetCookieHeader(
          `s=1; Secure; Max-Age=3600; Expires=${expiresText}`,
          url,
        );

        const set = new CookieJar();
        set.setCookie({
          name: 's',
          value: '1',
          domain: 'example.com',
          secure: true,
          maxAge: 3600,
          expires: expiresDate,
        });

        const restored = new CookieJar();
        restored.fromJSON({
          ...set.toJSON(),
          cookies: set.toJSON().cookies.map((cookie) => ({
            ...cookie,
            expires: expiresDate.toISOString(),
          })),
        } as never);

        for (const jar of [parsed, set, restored]) {
          const [cookie] = jar.getAllCookies();
          expect(cookie?.maxAge).toBe(3600);
          expect(cookie?.expires).toBeUndefined();
          expect(jar.getCookiesFor(url)).toHaveLength(1);
          expect(jar.toJSON().cookies[0]?.expires).toBeUndefined();
        }
      },
    );
  });

  describe('processResponseHeaders', () => {
    test('processes set-cookie header string', () => {
      jar.processResponseHeaders(
        { 'set-cookie': 'a=1; Path=/' },
        'https://example.com',
      );
      expect(jar.getCookieFor('a', 'https://example.com')?.value).toBe('1');
    });

    test("does not read another header's value, so a getter that throws there costs no cookie", () => {
      const headers: Record<string, string> = { 'set-cookie': 'a=1; Path=/' };
      let reads = 0;
      Object.defineProperty(headers, 'x-other', {
        enumerable: true,
        get() {
          reads++;
          throw new Error('getter boom');
        },
      });

      jar.processResponseHeaders(headers, 'https://example.com');

      expect(jar.getCookieFor('a', 'https://example.com')?.value).toBe('1');
      expect(reads).toBe(0);
    });

    test("reads a set-cookie array by index, not through the array's own iterator", () => {
      const lines = ['a=1; Path=/'];
      Object.defineProperty(lines, Symbol.iterator, {
        value: function* () {
          yield 'injected=1; Path=/';
        },
      });
      jar.processResponseHeaders(
        { 'set-cookie': lines },
        'https://example.com',
      );
      expect(jar.getCookieFor('a', 'https://example.com')?.value).toBe('1');
      expect(
        jar.getCookieFor('injected', 'https://example.com'),
      ).toBeUndefined();
    });

    test('processes set-cookie header array', () => {
      jar.processResponseHeaders(
        { 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'] },
        'https://example.com',
      );
      expect(jar.getCookieFor('a', 'https://example.com')?.value).toBe('1');
      expect(jar.getCookieFor('b', 'https://example.com')?.value).toBe('2');
    });

    test('finds Set-Cookie when the adapter uses standard HTTP header casing', () => {
      jar.processResponseHeaders(
        { 'Set-Cookie': 'a=1; Path=/' },
        'https://example.com',
      );
      expect(jar.getCookieFor('a', 'https://example.com')?.value).toBe('1');
    });

    test('processes multiple Set-Cookie lines with mixed-case key', () => {
      jar.processResponseHeaders(
        { 'Set-Cookie': ['a=1; Path=/', 'b=2; Path=/'] },
        'https://example.com',
      );
      expect(jar.getCookieFor('a', 'https://example.com')?.value).toBe('1');
      expect(jar.getCookieFor('b', 'https://example.com')?.value).toBe('2');
    });
  });

  describe('getCookiesFor', () => {
    test('returns matching cookies for url', () => {
      jar.setCookie({
        name: 'session',
        value: 'abc',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'other',
        value: 'xyz',
        domain: 'other.com',
        path: '/',
        createdAt: Date.now(),
      });

      const cookies = jar.getCookiesFor('https://example.com/page');
      expect(cookies).toHaveLength(1);
      expect(cookies[0].name).toBe('session');
    });

    test('matches subdomains', () => {
      jar.setCookie({
        name: 'shared',
        value: 'yes',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      const cookies = jar.getCookiesFor('https://api.example.com/endpoint');
      expect(cookies).toHaveLength(1);
    });

    test('host-only cookies do not match subdomains', () => {
      jar.parseSetCookieHeader(
        'session=abc123; Path=/',
        'https://api.example.com/login',
      );

      expect(
        jar.getCookieHeaderString('https://api.example.com/endpoint'),
      ).toBe('session=abc123');
      expect(
        jar.getCookieHeaderString('https://sub.api.example.com/endpoint'),
      ).toBe('');
    });

    test('omits Secure cookies for http URLs (RFC 6265 secure-only-flag)', () => {
      jar.setCookie({
        name: 'sid',
        value: 'secret',
        domain: 'example.com',
        path: '/',
        secure: true,
        createdAt: Date.now(),
      });

      expect(jar.getCookiesFor('https://example.com/')).toHaveLength(1);
      expect(jar.getCookiesFor('http://example.com/')).toHaveLength(0);
    });

    test('a loopback host over http is secure for cookies, as browsers treat it', () => {
      for (const origin of [
        'http://localhost:3000',
        'http://LOCALHOST.',
        'http://app.localhost',
        'http://127.0.0.1:8080',
        'http://2130706433',
        'http://[::1]:8080',
        'http://[0:0::1]',
      ]) {
        const local = new CookieJar();
        local.parseSetCookieHeader(
          'sid=1; Secure; HttpOnly; Path=/',
          `${origin}/login`,
        );
        local.parseSetCookieHeader(
          '__Host-id=2; Secure; Path=/',
          `${origin}/login`,
        );

        expect(local.getCookieHeaderString(`${origin}/`)).toBe(
          'sid=1; __Host-id=2',
        );
      }

      // Any other host over http is not, one that only names localhost included.
      const remote = new CookieJar();
      for (const url of [
        'http://example.com/',
        'http://localhost.example.com/',
        'http://127.0.0.1.nip.io/',
      ]) {
        remote.parseSetCookieHeader('sid=1; Secure; Path=/', url);
      }
      expect(remote.getAllCookies()).toHaveLength(0);
      remote.setCookie({
        name: 'sid',
        value: '1',
        domain: 'example.com',
        secure: true,
        createdAt: Date.now(),
      });
      expect(remote.getCookieHeaderString('http://example.com/')).toBe('');
      expect(
        remote.getCookieHeaderString('http://localhost.example.com/'),
      ).toBe('');
    });

    test('still sends non-Secure cookies over http', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.getCookiesFor('http://example.com/')).toHaveLength(1);
    });

    test('does not match parent domain from subdomain cookie', () => {
      jar.setCookie({
        name: 'sub',
        value: 'val',
        domain: 'api.example.com',
        path: '/',
        createdAt: Date.now(),
      });
      const cookies = jar.getCookiesFor('https://example.com/');
      expect(cookies).toHaveLength(0);
    });

    test('path matching — exact match', () => {
      jar.setCookie({
        name: 'admin',
        value: 'yes',
        domain: 'example.com',
        path: '/admin',
        createdAt: Date.now(),
      });
      expect(jar.getCookiesFor('https://example.com/admin')).toHaveLength(1);
      expect(
        jar.getCookiesFor('https://example.com/admin/settings'),
      ).toHaveLength(1);
      expect(jar.getCookiesFor('https://example.com/')).toHaveLength(0);
      expect(jar.getCookiesFor('https://example.com/adminfoo')).toHaveLength(0);
    });

    test('path matching — cookie-path ending with / (RFC 6265 §5.1.4 cond. 2)', () => {
      jar.setCookie({
        name: 'scoped',
        value: '1',
        domain: 'example.com',
        path: '/api/',
        createdAt: Date.now(),
      });
      expect(jar.getCookiesFor('https://example.com/api/users')).toHaveLength(
        1,
      );
      expect(jar.getCookiesFor('https://example.com/api/')).toHaveLength(1);
      expect(jar.getCookiesFor('https://example.com/api')).toHaveLength(0);
    });

    test('excludes expired cookies', () => {
      const past = new Date(Date.now() - 10_000);
      jar.setCookie({
        name: 'old',
        value: 'stale',
        domain: 'example.com',
        path: '/',
        expires: past,
        createdAt: Date.now(),
      });
      expect(jar.getCookiesFor('https://example.com/')).toHaveLength(0);
    });

    test('excludes maxAge-expired cookies', () => {
      jar.setCookie({
        name: 'short',
        value: 'lived',
        domain: 'example.com',
        path: '/',
        maxAge: 1,
        createdAt: Date.now() - 5000, // created 5s ago, maxAge=1s
      });
      expect(jar.getCookiesFor('https://example.com/')).toHaveLength(0);
    });
  });

  describe('getCookieFor', () => {
    test('returns named cookie matching url domain and path', () => {
      jar.setCookie({
        name: 'session',
        value: 'abc',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.getCookieFor('session', 'https://example.com')?.value).toBe(
        'abc',
      );
    });

    test('returns undefined when name does not match', () => {
      jar.setCookie({
        name: 'session',
        value: 'abc',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.getCookieFor('other', 'https://example.com')).toBeUndefined();
    });

    test('returns undefined when domain does not match', () => {
      jar.setCookie({
        name: 'session',
        value: 'abc',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.getCookieFor('session', 'https://other.com')).toBeUndefined();
    });

    test('finds cookie via subdomain lookup', () => {
      jar.setCookie({
        name: 'shared',
        value: 'yes',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.getCookieFor('shared', 'https://api.example.com')?.value).toBe(
        'yes',
      );
    });

    test('returns undefined for expired cookie', () => {
      jar.setCookie({
        name: 'old',
        value: 'stale',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expireStored(jar, 'old');
      expect(jar.getCookieFor('old', 'https://example.com')).toBeUndefined();
    });
  });

  describe('getStoredDomains', () => {
    test('returns empty array when no cookies', () => {
      expect(jar.getStoredDomains()).toHaveLength(0);
    });

    test('returns domains with counts', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'b',
        value: '2',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'c',
        value: '3',
        domain: 'other.com',
        path: '/',
        createdAt: Date.now(),
      });

      const domains = jar.getStoredDomains();
      expect(domains).toHaveLength(2);

      const exampleEntry = domains.find((d) => d.domain === 'example.com');
      const otherEntry = domains.find((d) => d.domain === 'other.com');
      expect(exampleEntry?.count).toBe(2);
      expect(otherEntry?.count).toBe(1);
    });

    test('counts include cookies from different paths on same domain', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'a',
        value: '2',
        domain: 'example.com',
        path: '/admin',
        createdAt: Date.now(),
      });

      const domains = jar.getStoredDomains();
      expect(domains).toHaveLength(1);
      expect(domains[0].count).toBe(2);
    });
  });

  describe('PSL private section (cookie tossing between tenants)', () => {
    // The ICANN half of the list alone reads `github.io` as an ordinary registrable
    // domain, so one tenant could set a cookie every other tenant on the platform would
    // send. Browsers consult the private half for exactly this; so does the jar.
    test.each([
      ['github.io', 'https://evil.github.io', 'https://victim.github.io'],
      [
        'herokuapp.com',
        'https://evil.herokuapp.com',
        'https://victim.herokuapp.com',
      ],
      [
        's3.amazonaws.com',
        'https://evil.s3.amazonaws.com',
        'https://victim.s3.amazonaws.com',
      ],
    ])(
      'refuses Domain=%s and cannot toss a cookie between tenants',
      (suffix, attacker, victim) => {
        jar.parseSetCookieHeader(
          `session=tossed; Domain=${suffix}; Path=/`,
          attacker,
        );

        expect(jar.getAllCookies()).toHaveLength(0);
        expect(jar.getCookieFor('session', victim)).toBeUndefined();
      },
    );

    test('tenants under a private suffix get separate buckets', () => {
      jar.parseSetCookieHeader(
        'session=mine; Path=/',
        'https://evil.github.io',
      );

      expect(jar.getCookieFor('session', 'https://evil.github.io')?.value).toBe(
        'mine',
      );
      expect(
        jar.getCookieFor('session', 'https://victim.github.io'),
      ).toBeUndefined();
    });

    test('a registrable domain under a private suffix still scopes its own subdomains', () => {
      jar.parseSetCookieHeader(
        'session=ok; Domain=mine.github.io; Path=/',
        'https://api.mine.github.io',
      );

      expect(
        jar.getCookieFor('session', 'https://api.mine.github.io')?.value,
      ).toBe('ok');
      // A domain cookie, not a host-only one: another subdomain, and the domain itself.
      expect(
        jar.getCookieFor('session', 'https://www.mine.github.io')?.value,
      ).toBe('ok');
      expect(jar.getCookieFor('session', 'https://mine.github.io')?.value).toBe(
        'ok',
      );
      expect(
        jar.getCookieFor('session', 'https://other.github.io'),
      ).toBeUndefined();
    });
  });

  describe('an IP request host matches its own literal only', () => {
    // RFC 6265 5.1.3 has no subdomain reading for an address, but the suffix test is a DNS
    // rule applied to text: `127.0.0.1` ends with `.0.1`, so `Domain=0.1` passed it. The
    // cookie was never *sent*, because an address buckets as itself and no lookup reaches
    // the `0.1` bucket - but that is a property of the bucketing rather than of the domain
    // check, so it stops protecting anything the next time bucketing changes.
    test.each([['0.1'], ['0.0.1'], ['1']])(
      'refuses Domain=%s from an IPv4 request host',
      (domain) => {
        jar.parseSetCookieHeader(
          `session=x; Domain=${domain}; Path=/`,
          'http://127.0.0.1/',
        );

        expect(jar.getAllCookies()).toHaveLength(0);
      },
    );

    test('refuses an IPv4 cookie domain as a DNS hostname suffix', () => {
      // WHATWG URL parsing currently rejects this hostname before storage. Exercise
      // the matcher too so its DNS rule does not depend on that upstream rejection.
      expect(jar['domainMatches']('evil.10.0.0.5', '10.0.0.5')).toBe(false);
      jar.parseSetCookieHeader(
        'session=x; Domain=10.0.0.5; Path=/',
        'http://evil.10.0.0.5/',
      );

      expect(jar.getAllCookies()).toHaveLength(0);
      expect(jar.getCookiesFor('http://10.0.0.5/')).toHaveLength(0);
    });

    test('accepts Domain= that is the address itself', () => {
      jar.parseSetCookieHeader(
        'session=x; Domain=127.0.0.1; Path=/',
        'http://127.0.0.1/',
      );

      expect(jar.getCookieFor('session', 'http://127.0.0.1/')?.value).toBe('x');
    });

    test('a host-only cookie on an IP is unaffected', () => {
      jar.parseSetCookieHeader('session=x; Path=/', 'http://127.0.0.1/');

      expect(jar.getCookieFor('session', 'http://127.0.0.1/')?.value).toBe('x');
    });

    test('an IPv6 literal keeps matching itself', () => {
      jar.parseSetCookieHeader('session=x; Path=/', 'http://[::1]/');

      expect(jar.getCookieFor('session', 'http://[::1]/')?.value).toBe('x');
    });
  });

  describe('bare hostnames as public suffixes (RFC 6265bis 5.5)', () => {
    test('a sibling host cannot claim Domain=localhost', () => {
      jar.parseSetCookieHeader(
        'session=tossed; Domain=localhost; Path=/',
        'https://evil.localhost/',
      );

      expect(jar.getAllCookies()).toHaveLength(0);
      expect(jar.getCookieFor('session', 'http://localhost/')).toBeUndefined();
    });

    test('the host itself may set Domain=localhost, host-only', () => {
      jar.parseSetCookieHeader(
        'session=mine; Domain=localhost; Path=/',
        'http://localhost/',
      );

      const stored = jar.getCookieFor('session', 'http://localhost/');

      expect(stored?.value).toBe('mine');
      // Kept, but stripped of reach: the attribute cannot widen it past the host that
      // sent it. Asserted on the flag rather than on a request to `sub.localhost`,
      // because that request proves nothing here - hosts under a bare name are bucketed
      // separately (`siteFor('sub.localhost')` is `'sub.localhost'`, not `'localhost'`),
      // so it comes back empty with or without the flag. The flag is what the attribute
      // decides, and `hostOnlyDomainMatches` is what it drives on the send path.
      expect(stored?.hostOnly).toBe(true);
    });

    test('a sibling cannot evict the cookie the host set for itself', () => {
      // The store-side half of the toss, and the one with teeth. `Max-Age=0` deletes by
      // the *cookie's* domain, not the request host, so `evil.localhost` naming
      // `Domain=localhost` would land on exactly the identity `http://localhost/` stored
      // under and delete it: log the victim out, or clear the anti-CSRF token, from a
      // sibling name anyone can take on a shared dev host. The `Domain=` branch refuses
      // it before the cookie is stored, so the deletion never runs.
      jar.parseSetCookieHeader('session=victim; Path=/', 'http://localhost/');

      jar.parseSetCookieHeader(
        'session=x; Domain=localhost; Path=/; Max-Age=0',
        'https://evil.localhost/',
      );

      expect(jar.getCookieFor('session', 'http://localhost/')?.value).toBe(
        'victim',
      );
    });

    test('a host-only cookie on localhost is unaffected', () => {
      jar.parseSetCookieHeader('session=mine; Path=/', 'http://localhost/');

      expect(jar.getCookieFor('session', 'http://localhost/')?.value).toBe(
        'mine',
      );
    });

    test('a subdomain of a bare name still scopes itself', () => {
      jar.parseSetCookieHeader(
        'session=mine; Domain=app.localhost; Path=/',
        'https://api.app.localhost/',
      );

      // `app.localhost` is a registrable name *under* the `localhost` suffix, so it is not
      // itself a public suffix and the cookie stays domain-scoped: this is the ordinary
      // `Domain=example.com` from `api.example.com` case, one suffix down. Making bare
      // names suffixes must not collapse that - a dev setup running several services under
      // one `app.localhost` still shares a session across them.
      const stored = jar.getCookieFor('session', 'https://api.app.localhost/');

      expect(stored?.value).toBe('mine');
      expect(stored?.hostOnly).toBe(false);
      // The spanning is real, not just bucket co-residency: the site's own host receives it.
      expect(jar.getCookieFor('session', 'https://app.localhost/')?.value).toBe(
        'mine',
      );
    });

    test('the same rule keeps a public-suffix cookie the host itself sets', () => {
      // `Domain=github.io` from `https://github.io/` itself is kept host-only, as RFC
      // 6265bis keeps it, rather than refused outright.
      jar.parseSetCookieHeader(
        'session=mine; Domain=github.io; Path=/',
        'https://github.io/',
      );

      const stored = jar.getCookieFor('session', 'https://github.io/');

      expect(stored?.value).toBe('mine');
      expect(stored?.hostOnly).toBe(true);
      // A request to `victim.github.io` would prove nothing - tenants of a public suffix
      // get one bucket each, so it never saw this cookie. The live assertion is the other
      // direction: a tenant still may not claim the suffix, which is the property the
      // §5.5 relaxation must not have loosened.
      const tenant = new CookieJar();

      tenant.parseSetCookieHeader(
        'session=tossed; Domain=github.io; Path=/',
        'https://evil.github.io/',
      );

      expect(tenant.getAllCookies()).toHaveLength(0);
    });

    test('remove opts a bare name back into spanning', () => {
      const scoped = new CookieJar({
        publicSuffixes: { remove: ['localhost'] },
      });

      scoped.parseSetCookieHeader(
        'session=shared; Domain=localhost; Path=/',
        'https://app.localhost/',
      );

      // Removing a suffix changes both admission and bucketing: every host below the
      // removed boundary can see a cookie scoped to it.
      expect(scoped.getCookieFor('session', 'http://localhost/')?.value).toBe(
        'shared',
      );
      expect(
        scoped.getCookieFor('session', 'http://other.localhost/')?.value,
      ).toBe('shared');
    });

    test('the host-only flag survives a persist/restore round trip', () => {
      // `hostOnly` is the *whole* of the §5.5 restriction - `domain` still reads
      // `localhost`, indistinguishable from a spanning cookie. `toJSON` writes the flag
      // and `setCookie` (which `fromJSON` replays through) has to honour it, or a jar
      // persisted and reloaded comes back with the attribute widened again and the toss
      // reopens across a restart.
      jar.parseSetCookieHeader(
        'session=mine; Domain=localhost; Path=/',
        'http://localhost/',
      );

      const restored = new CookieJar();

      expect(restored.fromJSON(JSON.parse(JSON.stringify(jar.toJSON())))).toBe(
        1,
      );
      expect(
        restored.getCookieFor('session', 'http://localhost/')?.hostOnly,
      ).toBe(true);
    });

    test('a tampered persisted public-suffix cookie cannot cross tenant buckets', () => {
      const restored = new CookieJar();

      expect(
        restored.fromJSON({
          cookies: [
            {
              name: 'session',
              value: 'tossed',
              domain: 'github.io',
              path: '/',
              hostOnly: false,
              createdAt: Date.now(),
            },
          ],
        }),
      ).toBe(1);

      expect(
        restored.getCookieFor('session', 'https://victim.github.io/'),
      ).toBeUndefined();
      expect(
        restored.getCookieFor('session', 'https://other.github.io/'),
      ).toBeUndefined();
    });
  });

  describe('publicSuffixes overrides', () => {
    test('add treats an internal suffix as public', () => {
      const scoped = new CookieJar({
        publicSuffixes: { add: ['corp.internal'] },
      });

      scoped.parseSetCookieHeader(
        'session=tossed; Domain=corp.internal; Path=/',
        'https://evil.corp.internal',
      );

      expect(scoped.getAllCookies()).toHaveLength(0);

      scoped.parseSetCookieHeader(
        'session=mine; Path=/',
        'https://evil.corp.internal',
      );

      expect(
        scoped.getCookieFor('session', 'https://victim.corp.internal'),
      ).toBeUndefined();
    });

    test('add accepts a leading dot, as Set-Cookie writes it', () => {
      const scoped = new CookieJar({
        publicSuffixes: { add: ['.corp.internal'] },
      });

      scoped.parseSetCookieHeader(
        'session=tossed; Domain=corp.internal; Path=/',
        'https://evil.corp.internal',
      );

      expect(scoped.getAllCookies()).toHaveLength(0);
    });

    test('add does not match a partial label', () => {
      const scoped = new CookieJar({
        publicSuffixes: { add: ['corp.internal'] },
      });

      scoped.parseSetCookieHeader(
        'session=ok; Domain=notcorp.internal; Path=/',
        'https://host.notcorp.internal',
      );

      expect(
        scoped.getCookieFor('session', 'https://host.notcorp.internal')?.value,
      ).toBe('ok');
    });

    test('remove opts a private suffix back out', () => {
      const scoped = new CookieJar({
        publicSuffixes: { remove: ['herokuapp.com'] },
      });

      scoped.parseSetCookieHeader(
        'session=shared; Domain=herokuapp.com; Path=/',
        'https://mine.herokuapp.com',
      );

      expect(
        scoped.getCookieFor('session', 'https://other.herokuapp.com')?.value,
      ).toBe('shared');
    });

    test('remove can opt a one-label suffix back into spanning', () => {
      const scoped = new CookieJar({
        publicSuffixes: { remove: ['com'] },
      });

      scoped.parseSetCookieHeader(
        'session=shared; Domain=com; Path=/',
        'https://mine.com',
      );

      expect(scoped.getCookieFor('session', 'https://other.com')?.value).toBe(
        'shared',
      );
      expect(
        scoped.getCookieFor('session', 'https://tenant.blogspot.com')?.value,
      ).toBe('shared');
    });

    test('keeps a trailing root dot as part of the host for domain and host-only cookies', () => {
      const domainCookie = new CookieJar();

      // A real domain cookie: `localhost` is a public suffix, so `Domain=localhost` is
      // stored host-only and never reached this path.
      domainCookie.parseSetCookieHeader(
        'session=domain; Domain=example.com.; Path=/',
        'https://www.example.com./',
      );

      expect(domainCookie.getAllCookies()[0]?.hostOnly).toBe(false);
      expect(
        domainCookie.getCookieFor('session', 'https://api.example.com./')
          ?.value,
      ).toBe('domain');
      expect(
        domainCookie.getCookieFor('session', 'https://www.example.com/'),
      ).toBeUndefined();

      const hostOnlyCookie = new CookieJar();

      hostOnlyCookie.parseSetCookieHeader(
        'session=host; Path=/',
        'https://example.com./',
      );

      expect(
        hostOnlyCookie.getCookieFor('session', 'https://example.com./')?.value,
      ).toBe('host');
      expect(
        hostOnlyCookie.getCookieFor('session', 'https://example.com/'),
      ).toBeUndefined();
    });

    test('an override on one jar does not reach another', () => {
      const scoped = new CookieJar({
        publicSuffixes: { remove: ['herokuapp.com'] },
      });

      scoped.parseSetCookieHeader(
        'session=shared; Domain=herokuapp.com; Path=/',
        'https://mine.herokuapp.com',
      );
      jar.parseSetCookieHeader(
        'session=shared; Domain=herokuapp.com; Path=/',
        'https://mine.herokuapp.com',
      );

      expect(scoped.getAllCookies()).toHaveLength(1);
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test.each([
      [{ add: [''] }, 'empty suffix'],
      [{ add: ['*.example.com'] }, 'wildcard'],
      [{ add: ['a..b'] }, 'empty label'],
      [{ add: ['https://corp.internal'] }, 'scheme'],
      [{ add: ['corp internal'] }, 'whitespace'],
      [{ add: ['corp/internal'] }, 'path separator'],
      [{ add: ['corp!.internal'] }, 'punctuation'],
      [{ add: [42 as unknown as string] }, 'non-string'],
      [{ add: ['corp.internal'], remove: ['corp.internal'] }, 'contradiction'],
    ])('throws on a %o config (%s)', (publicSuffixes) => {
      expect(() => new CookieJar({ publicSuffixes: publicSuffixes })).toThrow(
        TypeError,
      );
    });
  });

  describe('PSL validation (parseSetCookieHeader)', () => {
    test('rejects Domain= that is a public suffix', () => {
      jar.parseSetCookieHeader(
        'session=abc; Domain=co.uk; Path=/',
        'https://evil.co.uk',
      );
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('rejects Domain= that is a TLD', () => {
      jar.parseSetCookieHeader(
        'session=abc; Domain=com; Path=/',
        'https://example.com',
      );
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('rejects Domain= for a different domain than the request host', () => {
      jar.parseSetCookieHeader(
        'session=abc; Domain=other.com; Path=/',
        'https://example.com',
      );
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('accepts Domain= that is the request hostname', () => {
      jar.parseSetCookieHeader(
        'session=abc; Domain=example.com; Path=/',
        'https://example.com',
      );
      expect(jar.getCookieFor('session', 'https://example.com')?.value).toBe(
        'abc',
      );
    });

    test('accepts Domain= with mixed case (case-insensitive domain-match per RFC 6265 5.1.3)', () => {
      jar.parseSetCookieHeader(
        'session=abc; Domain=Example.Com; Path=/',
        'https://example.com',
      );

      const cookie = jar.getCookieFor('session', 'https://example.com');
      expect(cookie?.value).toBe('abc');
      expect(cookie?.domain).toBe('example.com');
    });

    test('accepts Domain= that is an apex of the request hostname', () => {
      jar.parseSetCookieHeader(
        'session=abc; Domain=example.com; Path=/',
        'https://api.example.com',
      );
      expect(
        jar.getCookieFor('session', 'https://api.example.com')?.value,
      ).toBe('abc');
    });

    test('strips leading dot from Domain= attribute', () => {
      jar.parseSetCookieHeader(
        'session=abc; Domain=.example.com; Path=/',
        'https://example.com',
      );
      const cookie = jar.getCookieFor('session', 'https://example.com');
      expect(cookie?.value).toBe('abc');
      expect(cookie?.domain).toBe('example.com');
    });

    test('a last empty Domain= or Domain=. makes the cookie host-only, as browsers store it', () => {
      jar.parseSetCookieHeader(
        'a=1; Domain=example.com; Domain=; Path=/',
        'https://www.example.com',
      );
      jar.parseSetCookieHeader(
        'b=2; Domain=example.com; Domain=.; Path=/',
        'https://www.example.com',
      );

      expect(jar.getCookieFor('a', 'https://api.example.com')).toBeUndefined();
      expect(jar.getCookieFor('a', 'https://www.example.com')?.value).toBe('1');
      expect(jar.getCookieFor('b', 'https://api.example.com')).toBeUndefined();
      expect(jar.getCookieFor('b', 'https://www.example.com')?.value).toBe('2');
    });

    test('empty Domain= or Domain=. is host-only and does not match subdomains', () => {
      jar.parseSetCookieHeader(
        'a=1; Domain=; Path=/',
        'https://api.example.com',
      );
      jar.parseSetCookieHeader(
        'b=2; Domain=.; Path=/',
        'https://api.example.com',
      );

      expect(jar.getCookieFor('a', 'https://api.example.com')?.value).toBe('1');
      expect(jar.getCookieFor('b', 'https://api.example.com')?.value).toBe('2');
      expect(
        jar.getCookieFor('a', 'https://sub.api.example.com'),
      ).toBeUndefined();
      expect(
        jar.getCookieFor('b', 'https://sub.api.example.com'),
      ).toBeUndefined();
    });

    test('allows localhost cookies', () => {
      jar.parseSetCookieHeader('session=abc; Path=/', 'http://localhost:3000');
      expect(jar.getCookieFor('session', 'http://localhost:3000')?.value).toBe(
        'abc',
      );
    });

    test('co.uk subdomain cookies work correctly', () => {
      jar.parseSetCookieHeader(
        'session=abc; Domain=example.co.uk; Path=/',
        'https://api.example.co.uk',
      );
      expect(
        jar.getCookieFor('session', 'https://api.example.co.uk')?.value,
      ).toBe('abc');
      expect(jar.getCookieFor('session', 'https://example.co.uk')?.value).toBe(
        'abc',
      );
      expect(
        jar.getCookieFor('session', 'https://other.co.uk'),
      ).toBeUndefined();
    });
  });

  describe('store-time scheme rules (RFC 6265bis)', () => {
    test('refuses a Secure cookie set over http', () => {
      jar.parseSetCookieHeader('session=evil; Secure', 'http://example.com/');

      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('accepts a Secure cookie set over https and wss, and sends it to both', () => {
      jar.parseSetCookieHeader('a=1; Secure', 'https://example.com/');
      jar.parseSetCookieHeader('b=2; Secure', 'wss://example.com/');

      expect(jar.getCookieFor('a', 'https://example.com/')?.value).toBe('1');
      expect(jar.getCookieFor('b', 'https://example.com/')?.value).toBe('2');
      expect(jar.getCookiesFor('wss://example.com/')).toHaveLength(2);
      expect(jar.getCookiesFor('ws://example.com/')).toHaveLength(0);
    });

    test('a scheme other than http, https, ws or wss stores no cookie and is sent none', () => {
      jar.parseSetCookieHeader('a=1; Path=/', 'https://example.com/');
      jar.parseSetCookieHeader('b=2; Path=/', 'ws://example.com/');

      for (const url of [
        'ftp://example.com/',
        'file://example.com/',
        'foo://EXAMPLE.com/',
        'blob:https://example.com/x',
      ]) {
        jar.parseSetCookieHeader('planted=1; Path=/', url);
        expect(jar.getCookieHeaderString(url)).toBe('');
        expect(jar.getCookieFor('a', url)).toBeUndefined();
      }

      expect(jar.getCookieHeaderString('https://example.com/')).toBe(
        'a=1; b=2',
      );
      expect(jar.getCookieHeaderString('wss://example.com/')).toBe('a=1; b=2');
    });

    test('a Secure cookie from http cannot replace the https session', () => {
      jar.parseSetCookieHeader('session=real; Secure', 'https://example.com/');
      jar.parseSetCookieHeader('session=evil; Secure', 'http://example.com/');

      expect(jar.getCookieFor('session', 'https://example.com/')?.value).toBe(
        'real',
      );
    });

    test('a non-Secure cookie from http cannot replace a stored Secure cookie', () => {
      // Cookie forcing: the plain-text hop plants `session` under the same key, and the
      // replacement would then go out over https as the real session.
      jar.parseSetCookieHeader('session=real; Secure', 'https://example.com/');
      jar.parseSetCookieHeader('session=evil', 'http://example.com/');

      expect(jar.getAllCookies()).toHaveLength(1);
      expect(jar.getCookieFor('session', 'https://example.com/')?.value).toBe(
        'real',
      );
      expect(jar.getCookiesFor('http://example.com/')).toHaveLength(0);
    });

    test('a Max-Age=0 from http cannot evict a stored Secure cookie', () => {
      jar.parseSetCookieHeader('session=real; Secure', 'https://example.com/');
      jar.parseSetCookieHeader('session=; Max-Age=0', 'http://example.com/');
      jar.parseSetCookieHeader(
        'session=; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
        'http://example.com/',
      );

      expect(jar.getCookieFor('session', 'https://example.com/')?.value).toBe(
        'real',
      );
    });

    test('a non-Secure cookie from http cannot shadow a Secure domain cookie from a subdomain', () => {
      // The stored cookie's `Domain=example.com` covers `sub.example.com`, so a
      // host-only `session` planted there would be sent beside the real one.
      jar.parseSetCookieHeader(
        'session=real; Secure; Domain=example.com',
        'https://example.com/',
      );
      jar.parseSetCookieHeader('session=evil', 'http://sub.example.com/');

      expect(jar.getAllCookies()).toHaveLength(1);
      expect(
        jar.getCookiesFor('https://sub.example.com/').map((c) => c.value),
      ).toEqual(['real']);
    });

    test('a non-Secure cookie from http cannot shadow a Secure cookie under its path', () => {
      jar.parseSetCookieHeader(
        'session=real; Secure; Path=/',
        'https://example.com/',
      );
      jar.parseSetCookieHeader(
        'session=evil; Path=/admin',
        'http://example.com/admin',
      );

      expect(jar.getAllCookies()).toHaveLength(1);
      expect(
        jar.getCookiesFor('https://example.com/admin').map((c) => c.value),
      ).toEqual(['real']);
    });

    test('a wider Domain= cookie from http cannot shadow a host-only Secure cookie on a subdomain', () => {
      // The other direction of RFC 6265bis's "or vice versa": the stored host-only
      // cookie on `app.example.com` is under the planted `Domain=example.com`, and the
      // send path would deliver both to `https://app.example.com`.
      jar.parseSetCookieHeader(
        'session=real; Secure',
        'https://app.example.com/',
      );
      jar.parseSetCookieHeader(
        'session=evil; Domain=example.com',
        'http://example.com/',
      );

      expect(jar.getAllCookies()).toHaveLength(1);
      expect(
        jar.getCookiesFor('https://app.example.com/').map((c) => c.value),
      ).toEqual(['real']);
    });

    test('the domain check ignores hostOnly in both directions, as the RFC does', () => {
      // A host-only Secure cookie on the apex would not be *sent* to a subdomain, but
      // RFC 6265bis §5.7 refuses on domain-match alone; the stricter reading costs
      // nothing but a same-named plain-text cookie in the same tree.
      jar.parseSetCookieHeader('host=real; Secure', 'https://example.com/');
      jar.parseSetCookieHeader('host=other', 'http://sub.example.com/');

      expect(jar.getAllCookies()).toHaveLength(1);
      expect(jar.getCookiesFor('http://sub.example.com/')).toHaveLength(0);
    });

    test.each([
      {
        direction: 'a wider plant over a Secure cookie behind a listed suffix',
        secureURL: 'https://t.compute-1.amazonaws.com/',
        secureHeader: 'session=real; Secure',
        plantURL: 'http://b.s3.amazonaws.com/',
        plantHeader: 'session=evil; Domain=amazonaws.com',
      },
      {
        direction: 'a plant behind a listed suffix under a wider Secure cookie',
        secureURL: 'https://b.s3.amazonaws.com/',
        secureHeader: 'session=real; Secure; Domain=amazonaws.com',
        plantURL: 'http://t.compute-1.amazonaws.com/',
        plantHeader: 'session=evil',
      },
    ])(
      'the shadow check reaches across sites: $direction',
      ({ secureURL, secureHeader, plantURL, plantHeader }) => {
        // With `s3.amazonaws.com` removed, `amazonaws.com` is a site holding the wider
        // cookie, and `t.compute-1.amazonaws.com` is a site of its own beneath it: the
        // two cookies are filed apart, and the send path delivers both to the tenant.
        const sites = new CookieJar({
          publicSuffixes: { remove: ['s3.amazonaws.com'] },
        });
        sites.parseSetCookieHeader(secureHeader, secureURL);
        sites.parseSetCookieHeader(plantHeader, plantURL);

        expect(sites.getAllCookies().map((c) => c.value)).toEqual(['real']);
      },
    );

    test('getCookieFor with an unset name finds nothing', () => {
      jar.parseSetCookieHeader('session=secret', 'https://example.com/');

      expect(
        jar.getCookieFor(
          undefined as unknown as string,
          'https://example.com/',
        ),
      ).toBeUndefined();
    });

    test('a wider-path cookie from http is stored beside a path-scoped Secure cookie, as browsers store it', () => {
      jar.parseSetCookieHeader(
        'scoped=real; Secure; Path=/admin',
        'https://example.com/admin',
      );
      jar.parseSetCookieHeader('scoped=other; Path=/', 'http://example.com/');

      expect(
        jar
          .getCookiesFor('https://example.com/admin')
          .filter((c) => c.name === 'scoped')
          .map((c) => c.value),
      ).toEqual(['real', 'other']);
    });

    test("a non-Secure cookie outside the Secure cookie's domain tree is stored", () => {
      jar.parseSetCookieHeader('session=real; Secure', 'https://example.com/');
      jar.parseSetCookieHeader('session=elsewhere', 'http://example.org/');

      expect(jar.getCookieFor('session', 'http://example.org/')?.value).toBe(
        'elsewhere',
      );
      expect(jar.getCookieFor('session', 'https://example.com/')?.value).toBe(
        'real',
      );
    });

    test('a non-Secure cookie from https may replace a Secure cookie', () => {
      // The rule guards the plain-text hop only; RFC 6265bis leaves a secure origin free
      // to downgrade its own cookie.
      jar.parseSetCookieHeader('session=real; Secure', 'https://example.com/');
      jar.parseSetCookieHeader('session=plain', 'https://example.com/');

      const stored = jar.getCookieFor('session', 'https://example.com/');
      expect(stored?.value).toBe('plain');
      expect(stored?.secure).toBeUndefined();
    });

    test('a non-Secure cookie from http still replaces a non-Secure cookie', () => {
      jar.parseSetCookieHeader('pref=a', 'https://example.com/');
      jar.parseSetCookieHeader('pref=b', 'http://example.com/');

      expect(jar.getCookieFor('pref', 'http://example.com/')?.value).toBe('b');
    });

    test('a Secure cookie restored through fromJSON() is protected the same way', () => {
      // `fromJSON` keeps each cookie's `Secure` flag, so the response-parsing guard keeps
      // an insecure cookie from replacing a restored Secure one, as it does for one the
      // jar stored from a response.
      const persisted = new CookieJar();
      persisted.parseSetCookieHeader(
        'session=real; Secure',
        'https://example.com/',
      );

      expect(jar.fromJSON(JSON.parse(JSON.stringify(persisted.toJSON())))).toBe(
        1,
      );

      jar.parseSetCookieHeader('session=evil', 'http://example.com/');
      jar.parseSetCookieHeader('session=; Max-Age=0', 'http://example.com/');

      expect(jar.getAllCookies()).toHaveLength(1);
      expect(jar.getCookieFor('session', 'https://example.com/')?.value).toBe(
        'real',
      );
    });

    test('setCookie() is not scheme-gated', () => {
      // The programmatic path has no request URL to judge; a caller restoring or
      // seeding a jar stores what it says.
      expect(
        jar.setCookie({
          name: 'session',
          value: 'seeded',
          domain: 'example.com',
          path: '/',
          secure: true,
        }),
      ).toBe(true);
      expect(
        jar.setCookie({
          name: 'session',
          value: 'replaced',
          domain: 'example.com',
          path: '/',
        }),
      ).toBe(true);

      expect(jar.getCookieFor('session', 'http://example.com/')?.value).toBe(
        'replaced',
      );
    });
  });

  describe('cookie name prefixes (RFC 6265bis)', () => {
    test('__Secure- requires the Secure attribute', () => {
      jar.parseSetCookieHeader('__Secure-id=1', 'https://example.com/');
      expect(jar.getAllCookies()).toHaveLength(0);

      jar.parseSetCookieHeader('__Secure-id=1; Secure', 'https://example.com/');
      expect(
        jar.getCookieFor('__Secure-id', 'https://example.com/')?.value,
      ).toBe('1');
    });

    test('__Secure- over http is refused even with the Secure attribute', () => {
      jar.parseSetCookieHeader('__Secure-id=1; Secure', 'http://example.com/');
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('__Host- requires Secure, no Domain, and Path=/', () => {
      jar.parseSetCookieHeader('__Host-id=1; Path=/', 'https://example.com/');
      jar.parseSetCookieHeader(
        '__Host-id=2; Secure; Path=/; Domain=example.com',
        'https://example.com/',
      );
      jar.parseSetCookieHeader(
        '__Host-id=3; Secure; Path=/app',
        'https://example.com/app',
      );
      expect(jar.getAllCookies()).toHaveLength(0);

      // An omitted Path is refused even where it would default to `/`, as RFC 6265bis
      // and browsers require the attribute.
      jar.parseSetCookieHeader('__Host-id=4; Secure', 'https://example.com/');
      jar.parseSetCookieHeader('__Host-id=4b; Secure', 'https://example.com');
      jar.parseSetCookieHeader(
        '__Host-id=refused; Secure',
        'https://example.com/app/page',
      );
      expect(jar.getAllCookies()).toHaveLength(0);

      jar.parseSetCookieHeader(
        '__Host-id=5; Secure; Path=/',
        'https://example.com/deep/path',
      );
      const stored = jar.getCookieFor('__Host-id', 'https://example.com/');
      expect(stored?.value).toBe('5');
      expect(stored?.hostOnly).toBe(true);
      expect(stored?.path).toBe('/');
      expect(jar.getCookiesFor('https://sub.example.com/')).toHaveLength(0);
    });

    test('__Host- treats an empty Domain= as absent, as the jar does', () => {
      // `Domain=` and `Domain=.` parse to `''` and are stored host-only everywhere else
      // in the jar; the prefix rule agrees rather than refusing what the store would
      // have made host-only anyway.
      jar.parseSetCookieHeader(
        '__Host-id=1; Secure; Path=/; Domain=',
        'https://example.com/',
      );

      const stored = jar.getCookieFor('__Host-id', 'https://example.com/');
      expect(stored?.value).toBe('1');
      expect(stored?.hostOnly).toBe(true);
      expect(jar.getCookiesFor('https://sub.example.com/')).toHaveLength(0);
    });

    test('setCookie() and fromJSON() enforce the prefix attributes too', () => {
      // No request URL is needed to check the attributes a prefix promises, so the
      // programmatic path holds them as well: a persisted jar tampered into a
      // `__Host-` cookie with `hostOnly` cleared would otherwise be restored and sent to
      // every subdomain under a name that tells a server it was set host-only at `/`.
      const base = { value: '1', domain: 'example.com', createdAt: Date.now() };

      expect(jar.setCookie({ ...base, name: '__Secure-id', path: '/' })).toBe(
        false,
      );
      expect(
        jar.setCookie({ ...base, name: '__Host-id', path: '/', secure: true }),
      ).toBe(false);
      expect(
        jar.setCookie({
          ...base,
          name: '__Host-id',
          path: '/app',
          secure: true,
          hostOnly: true,
        }),
      ).toBe(false);
      expect(jar.getAllCookies()).toHaveLength(0);

      expect(
        jar.setCookie({
          ...base,
          name: '__Secure-id',
          path: '/',
          secure: true,
        }),
      ).toBe(true);
      expect(
        jar.setCookie({
          ...base,
          name: '__Host-id',
          path: '/',
          secure: true,
          hostOnly: true,
        }),
      ).toBe(true);

      const tampered = new CookieJar();
      const restoredCount = tampered.fromJSON({
        cookies: [
          { ...base, name: '__Host-session', path: '/', secure: true },
          {
            ...base,
            name: '__Host-ok',
            path: '/',
            secure: true,
            hostOnly: true,
          },
        ],
      });

      expect(restoredCount).toBe(1);
      expect(tampered.getCookiesFor('https://sub.example.com/')).toHaveLength(
        0,
      );
      expect(
        tampered.getCookieFor('__Host-ok', 'https://example.com/')?.value,
      ).toBe('1');
    });

    test.each([
      ['__Http-id=1; Secure; HttpOnly; Path=/app; Domain=example.com', true],
      ['__http-id=1; Secure; HttpOnly', true],
      ['__Http-id=1; Secure', false],
      ['__Http-id=1; HttpOnly', false],
      ['__Host-Http-id=1; Secure; HttpOnly; Path=/', true],
      ['__HOST-HTTP-id=1; Secure; HttpOnly; Path=/', true],
      ['__Host-Http-id=1; Secure; Path=/', false],
      ['__Host-Http-id=1; HttpOnly; Path=/', false],
      ['__Host-Http-id=1; Secure; HttpOnly; Path=/; Domain=example.com', false],
      ['__Host-Http-id=1; Secure; HttpOnly; Path=/app', false],
      ['__Host-Http-id=1; Secure; HttpOnly', false],
    ])(
      'the __Http- and __Host-Http- prefixes, as Chrome and Firefox enforce them: %s is stored: %p',
      (header, isStored) => {
        jar.parseSetCookieHeader(header, 'https://example.com/app/page');
        expect(jar.getAllCookies()).toHaveLength(isStored ? 1 : 0);
      },
    );

    test.each([
      ['HttpOnly with a 1024-octet value', true, 'Secure', 'HttpOnly', 1024],
      ['HttpOnly with a 1025-octet value', false, 'Secure', 'HttpOnly', 1025],
      ['Secure with a 1025-octet value', false, 'HttpOnly', 'Secure', 1025],
    ] as const)(
      'a flag whose value is over 1024 octets is ignored, as any attribute is (RFC 6265bis §5.6): __Http-id with %s is stored: %p',
      (_label, isStored, otherFlag, sizedFlag, valueLength) => {
        jar.parseSetCookieHeader(
          `__Http-id=1; ${otherFlag}; ${sizedFlag}=${'x'.repeat(valueLength)}`,
          'https://example.com/app/page',
        );
        expect(jar.getAllCookies()).toHaveLength(isStored ? 1 : 0);
      },
    );

    test('setCookie() and fromJSON() require httpOnly for __Http- and __Host-Http-', () => {
      const base = {
        value: '1',
        domain: 'example.com',
        path: '/',
        secure: true,
        hostOnly: true,
      };

      expect(jar.setCookie({ ...base, name: '__Http-id' })).toBe(false);
      expect(jar.setCookie({ ...base, name: '__Host-Http-id' })).toBe(false);
      expect(
        jar.setCookie({
          ...base,
          name: '__Host-Http-id',
          path: '/app',
          httpOnly: true,
        }),
      ).toBe(false);
      expect(jar.getAllCookies()).toHaveLength(0);

      expect(
        jar.setCookie({ ...base, name: '__Http-id', httpOnly: true }),
      ).toBe(true);
      expect(
        jar.setCookie({ ...base, name: '__Host-Http-id', httpOnly: true }),
      ).toBe(true);

      const restored = new CookieJar();
      const createdAt = Date.now();

      expect(
        restored.fromJSON({
          cookies: [
            { ...base, createdAt, name: '__Http-a' },
            { ...base, createdAt, name: '__Host-Http-b' },
            { ...base, createdAt, name: '__Http-ok', httpOnly: true },
            { ...base, createdAt, name: '__Host-Http-ok', httpOnly: true },
          ],
        }),
      ).toBe(2);
      expect(
        restored
          .getAllCookies()
          .map((cookie) => cookie.name)
          .sort(),
      ).toEqual(['__Host-Http-ok', '__Http-ok']);
    });

    test('prefixes match case-insensitively', () => {
      jar.parseSetCookieHeader('__host-id=1; Path=/', 'https://example.com/');
      jar.parseSetCookieHeader('__SECURE-id=1', 'https://example.com/');
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('a name that merely contains a prefix is unaffected', () => {
      jar.parseSetCookieHeader('x__Host-id=1', 'https://example.com/');
      expect(
        jar.getCookieFor('x__Host-id', 'https://example.com/')?.value,
      ).toBe('1');
    });
  });

  describe('getCookieHeaderString', () => {
    test('returns cookie header string', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'b',
        value: '2',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      const header = jar.getCookieHeaderString('https://example.com/');
      expect(header).toContain('a=1');
      expect(header).toContain('b=2');
    });

    test('returns empty string when no matching cookies', () => {
      const header = jar.getCookieHeaderString('https://example.com/');
      expect(header).toBe('');
    });

    test('omits expired cookies (never sends them on the wire)', () => {
      jar.setCookie({
        name: 'stale',
        value: 'no',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expireStored(jar, 'stale');
      expect(jar.getCookieHeaderString('https://example.com/')).toBe('');
    });

    test('orders more specific path cookies before less specific ones', () => {
      jar.setCookie({
        name: 'sid',
        value: 'root',
        domain: 'example.com',
        path: '/',
        createdAt: 1,
      });
      jar.setCookie({
        name: 'sid',
        value: 'admin',
        domain: 'example.com',
        path: '/admin',
        createdAt: 2,
      });

      expect(jar.getCookieHeaderString('https://example.com/admin')).toBe(
        'sid=admin; sid=root',
      );
      expect(jar.getCookieFor('sid', 'https://example.com/admin')?.value).toBe(
        'admin',
      );
    });
  });

  describe('bucket pruning', () => {
    test('site bucket removed when last cookie expires and clearExpiredCookies runs', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expireStored(jar, 'a');
      expect(jar.getStoredDomains()).toHaveLength(1);
      jar.clearExpiredCookies();
      expect(jar.getStoredDomains()).toHaveLength(0);
    });

    test('site bucket removed when Max-Age=0 deletes last cookie', () => {
      jar.parseSetCookieHeader('session=abc; Path=/', 'https://example.com');
      expect(jar.getStoredDomains()).toHaveLength(1);
      jar.parseSetCookieHeader(
        'session=; Max-Age=0; Path=/',
        'https://example.com',
      );
      expect(jar.getStoredDomains()).toHaveLength(0);
    });

    test('site bucket remains when other cookies still exist', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expireStored(jar, 'a');
      jar.setCookie({
        name: 'b',
        value: '2',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.clearExpiredCookies();
      expect(jar.getStoredDomains()).toHaveLength(1);
      expect(jar.getStoredDomains()[0].count).toBe(1);
    });
  });

  describe('clearExpiredCookies', () => {
    test('removes expired cookies and returns the count removed', () => {
      jar.setCookie({
        name: 'fresh',
        value: 'yes',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'stale',
        value: 'no',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expireStored(jar, 'stale');

      expect(jar.clearExpiredCookies()).toBe(1);
      expect(jar.getAllCookies()).toHaveLength(1);
      expect(jar.getAllCookies()[0].name).toBe('fresh');
    });

    test('returns 0 when no cookies are expired', () => {
      jar.setCookie({
        name: 'fresh',
        value: 'yes',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.clearExpiredCookies()).toBe(0);
    });
  });

  describe('clear', () => {
    test('clear() removes all cookies', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'b',
        value: '2',
        domain: 'other.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.clear()).toBe(2);
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('clear(host, hostname) removes only cookies for that exact hostname', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'b',
        value: '2',
        domain: 'api.example.com',
        path: '/',
        createdAt: Date.now(),
      });

      jar.clear('example.com', 'hostname');

      expect(jar.getCookieFor('a', 'https://example.com')).toBeUndefined();
      expect(jar.getCookieFor('b', 'https://api.example.com')?.value).toBe('2');
    });

    test('clear(host, hostname) matches stored domain case-insensitively', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.clear('Example.COM', 'hostname');
      expect(jar.getCookieFor('a', 'https://example.com')).toBeUndefined();
    });

    test('clear(host, hostname) prunes the site bucket when last cookie removed', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.clear('example.com', 'hostname');
      expect(jar.getStoredDomains()).toHaveLength(0);
    });

    test('clear(host, domain) removes all cookies for the site and its subdomains', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'b',
        value: '2',
        domain: 'api.example.com',
        path: '/',
        createdAt: Date.now(),
      });
      jar.setCookie({
        name: 'c',
        value: '3',
        domain: 'other.com',
        path: '/',
        createdAt: Date.now(),
      });

      expect(jar.clear('example.com', 'domain')).toBe(2);

      expect(jar.getCookieFor('a', 'https://example.com')).toBeUndefined();
      expect(jar.getCookieFor('b', 'https://api.example.com')).toBeUndefined();
      expect(jar.getCookieFor('c', 'https://other.com')?.value).toBe('3');
    });

    test('clear(host, domain) accepts any hostname in the site', () => {
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar.clear('api.example.com', 'domain')).toBe(1);
      expect(jar.getAllCookies()).toHaveLength(0);
    });

    test('clear(host, domain) under a removed suffix clears the host site, not the other sites behind a suffix still listed', () => {
      const scoped = new CookieJar({ publicSuffixes: { remove: ['uk'] } });

      scoped.parseSetCookieHeader('x=host; Path=/', 'https://x.co.uk/');
      scoped.parseSetCookieHeader(
        'x=domain; Domain=x.co.uk; Path=/',
        'https://www.x.co.uk/',
      );
      scoped.parseSetCookieHeader('y=host; Path=/', 'https://y.co.uk/');
      scoped.parseSetCookieHeader(
        'shared=uk; Domain=uk; Path=/',
        'https://plain.uk/',
      );

      expect(scoped.clear('www.x.co.uk', 'domain')).toBe(2);
      expect(scoped.getCookieHeaderString('https://x.co.uk/')).toBe(
        'shared=uk',
      );
      expect(scoped.getCookieHeaderString('https://y.co.uk/')).toBe(
        'y=host; shared=uk',
      );

      // `co.uk` is still a suffix, so clearing it reaches every site beneath it - but
      // not the `Domain=uk` cookie above it.
      expect(scoped.clear('co.uk', 'domain')).toBe(1);
      expect(scoped.getStoredDomains()).toEqual([{ domain: 'uk', count: 1 }]);
    });

    test("a Domain= above the request host's site is refused, as browsers refuse it, under a removal", () => {
      // With `uk` removed, `co.uk` is still a suffix: `x.co.uk` is a site of its own and
      // may not reach `uk`, while `plain.uk`, whose site the removal widened to `uk`, may.
      const uk = new CookieJar({ publicSuffixes: { remove: ['uk'] } });
      uk.parseSetCookieHeader('a=1; Domain=uk; Path=/', 'https://x.co.uk/');
      uk.parseSetCookieHeader('b=2; Domain=uk; Path=/', 'https://plain.uk/');
      expect(uk.getCookieHeaderString('https://x.co.uk/')).toBe('b=2');

      // With `co.uk` removed as well, `x.co.uk` belongs to the `uk` site.
      const both = new CookieJar({
        publicSuffixes: { remove: ['uk', 'co.uk'] },
      });
      both.parseSetCookieHeader('a=1; Domain=uk; Path=/', 'https://x.co.uk/');
      expect(both.getCookieHeaderString('https://y.org.uk/')).toBe('a=1');

      // `!city.kawasaki.jp` keeps `city.kawasaki.jp` a site with `jp` removed.
      const jp = new CookieJar({ publicSuffixes: { remove: ['jp'] } });
      for (const domain of ['kawasaki.jp', 'jp']) {
        jp.parseSetCookieHeader(
          `c=1; Domain=${domain}; Path=/`,
          'https://x.city.kawasaki.jp/',
        );
      }
      expect(jp.getStoredDomains()).toEqual([]);

      // With `com` removed, `app.blogspot.com` may not set `Domain=com`, but is sent the
      // one `x.example.com` sets.
      const com = new CookieJar({ publicSuffixes: { remove: ['com'] } });
      com.parseSetCookieHeader(
        'd=1; Domain=com; Path=/',
        'https://app.blogspot.com/',
      );
      com.parseSetCookieHeader(
        'e=2; Domain=com; Path=/',
        'https://x.example.com/',
      );
      expect(com.getCookieHeaderString('https://app.blogspot.com/')).toBe(
        'e=2',
      );
    });

    test('a removed suffix below a name that is no suffix joins the site above it', () => {
      // `amazonaws.com` is no suffix, so with `s3.amazonaws.com` removed its tenants are
      // part of the `amazonaws.com` site: they may set a cookie for it, and clearing
      // any one host's domain reaches them all.
      const scoped = new CookieJar({
        publicSuffixes: { remove: ['s3.amazonaws.com'] },
      });

      scoped.parseSetCookieHeader(
        'shared=1; Domain=amazonaws.com; Path=/',
        'https://bucket.s3.amazonaws.com/',
      );
      scoped.parseSetCookieHeader('a=1; Path=/', 'https://x.amazonaws.com/');
      scoped.parseSetCookieHeader(
        'b=2; Path=/',
        'https://other.s3.amazonaws.com/',
      );
      scoped.parseSetCookieHeader('c=3; Path=/', 'https://example.com/');

      expect(scoped.getCookieHeaderString('https://www.amazonaws.com/')).toBe(
        'shared=1',
      );
      expect(scoped.clear('bucket.s3.amazonaws.com', 'domain')).toBe(3);
      expect(scoped.getStoredDomains()).toEqual([
        { domain: 'example.com', count: 1 },
      ]);
    });

    test('a removed suffix that is one through a wildcard rule is the registrable domain, so its Domain= cannot reach the wildcard base', () => {
      // `sch.uk` and `kawasaki.jp` are no suffixes themselves (the rules are `*.sch.uk`
      // and `*.kawasaki.jp`), so widening past the removal would reach them and every
      // other registrant under them.
      for (const [removed, base, sibling] of [
        ['foo.sch.uk', 'sch.uk', 'x.other.sch.uk'],
        ['foo.kawasaki.jp', 'kawasaki.jp', 'x.bar.kawasaki.jp'],
      ]) {
        const scoped = new CookieJar({ publicSuffixes: { remove: [removed] } });

        scoped.parseSetCookieHeader(
          `sid=1; Domain=${base}; Path=/`,
          `https://a.${removed}/`,
        );
        expect(scoped.getAllCookies()).toEqual([]);

        scoped.parseSetCookieHeader(
          `own=1; Domain=${removed}; Path=/`,
          `https://a.${removed}/`,
        );
        expect(scoped.getCookieHeaderString(`https://b.${removed}/`)).toBe(
          'own=1',
        );
        expect(scoped.getCookieHeaderString(`https://${sibling}/`)).toBe('');
      }
    });

    test('clear(host, domain) on a removed suffix clears everything under it, as on a listed one', () => {
      const scoped = new CookieJar({ publicSuffixes: { remove: ['uk'] } });

      scoped.parseSetCookieHeader('x=host; Path=/', 'https://x.co.uk/');
      scoped.parseSetCookieHeader('y=host; Path=/', 'https://a.y.org.uk/');
      scoped.parseSetCookieHeader('plain=1; Path=/', 'https://plain.uk/');
      scoped.parseSetCookieHeader(
        'shared=uk; Domain=uk; Path=/',
        'https://plain.uk/',
      );
      scoped.parseSetCookieHeader('other=1; Path=/', 'https://example.com/');

      // `x.co.uk` and `y.org.uk` stay sites of their own, behind `co.uk` and `org.uk`,
      // but naming `uk` itself reaches every host under it, as it does with no removal.
      expect(scoped.clear('uk', 'domain')).toBe(4);
      expect(scoped.getStoredDomains()).toEqual([
        { domain: 'example.com', count: 1 },
      ]);
    });

    test('clear(host, domain) on a removed TLD reaches the sites behind the suffixes still listed beneath it', () => {
      const scoped = new CookieJar({ publicSuffixes: { remove: ['com'] } });

      scoped.parseSetCookieHeader('a=1; Path=/', 'https://x.example.com/');
      scoped.parseSetCookieHeader('b=2; Path=/', 'https://app.blogspot.com/');
      scoped.parseSetCookieHeader(
        'c=3; Path=/',
        'https://bucket.s3.amazonaws.com/',
      );
      scoped.parseSetCookieHeader('d=4; Path=/', 'https://example.org/');

      expect(scoped.clear('com.', 'domain')).toBe(0);
      expect(scoped.clear('com', 'domain')).toBe(3);
      expect(scoped.getStoredDomains()).toEqual([
        { domain: 'example.org', count: 1 },
      ]);
    });

    test('clear(host, domain) on a removed suffix beneath another removed one clears the site it joined', () => {
      const scoped = new CookieJar({
        publicSuffixes: { remove: ['uk', 'co.uk'] },
      });

      scoped.parseSetCookieHeader('x=host; Path=/', 'https://x.co.uk/');
      scoped.parseSetCookieHeader('y=host; Path=/', 'https://y.org.uk/');
      scoped.parseSetCookieHeader(
        'shared=uk; Domain=uk; Path=/',
        'https://x.co.uk/',
      );

      // `co.uk` belongs to the `uk` site, as `x.co.uk` does, so naming either clears it;
      // `y.org.uk` stays a site of its own behind `org.uk`.
      expect(scoped.clear('co.uk', 'domain')).toBe(2);
      expect(scoped.getStoredDomains()).toEqual([
        { domain: 'y.org.uk', count: 1 },
      ]);
    });

    test('clear(host, domain) on a removed suffix clears as much as on a host beneath it', () => {
      const fill = (): CookieJar => {
        const scoped = new CookieJar({
          publicSuffixes: { remove: ['s3.amazonaws.com'] },
        });
        scoped.parseSetCookieHeader('a=1; Path=/', 'https://x.amazonaws.com/');
        scoped.parseSetCookieHeader(
          'b=2; Path=/',
          'https://bucket.s3.amazonaws.com/',
        );
        scoped.parseSetCookieHeader('c=3; Path=/', 'https://amazonaws.com/');
        scoped.parseSetCookieHeader(
          'd=4; Domain=amazonaws.com; Path=/',
          'https://s3.amazonaws.com/',
        );
        scoped.parseSetCookieHeader('e=5; Path=/', 'https://example.com/');
        return scoped;
      };

      for (const host of ['bucket.s3.amazonaws.com', 's3.amazonaws.com']) {
        const scoped = fill();
        expect(scoped.clear(host, 'domain')).toBe(4);
        expect(scoped.getStoredDomains()).toEqual([
          { domain: 'example.com', count: 1 },
        ]);
      }
    });

    test('clear(host, domain) for the site a removal joined leaves a site behind a suffix still listed', () => {
      // With `com` removed, every host directly under `com` belongs to the `com` site, but
      // `blogspot.com` is still a suffix, so `app.blogspot.com` is a site of its own.
      const scoped = new CookieJar({ publicSuffixes: { remove: ['com'] } });

      scoped.parseSetCookieHeader('a=1; Path=/', 'https://x.example.com/');
      scoped.parseSetCookieHeader(
        'b=2; Domain=example.com; Path=/',
        'https://x.example.com/',
      );
      scoped.parseSetCookieHeader(
        'c=3; Domain=com; Path=/',
        'https://x.example.com/',
      );
      scoped.parseSetCookieHeader('d=4; Path=/', 'https://app.blogspot.com/');

      expect(scoped.clear('x.example.com', 'domain')).toBe(3);
      expect(scoped.getStoredDomains()).toEqual([
        { domain: 'app.blogspot.com', count: 1 },
      ]);
    });

    test('clear(host, domain) under a removed suffix leaves a site behind a nested suffix', () => {
      // With `cn` removed, `com.cn` is still a suffix, so `amazonaws.com.cn` is a site
      // of its own - and `s3.cn-north-1.amazonaws.com.cn` a suffix beneath it, whose
      // tenants are sites of their own again.
      const scoped = new CookieJar({ publicSuffixes: { remove: ['cn'] } });

      scoped.parseSetCookieHeader(
        'a=1; Path=/',
        'https://www.amazonaws.com.cn/',
      );
      scoped.parseSetCookieHeader(
        'b=2; Path=/',
        'https://bucket.s3.cn-north-1.amazonaws.com.cn/',
      );
      scoped.parseSetCookieHeader('c=3; Path=/', 'https://other.com.cn/');

      expect(scoped.clear('amazonaws.com.cn', 'domain')).toBe(1);
      expect(
        scoped
          .getStoredDomains()
          .map((entry) => entry.domain)
          .sort(),
      ).toEqual(['bucket.s3.cn-north-1.amazonaws.com.cn', 'other.com.cn']);
    });

    test('clear(host, domain) under a single removed suffix clears every site it joined', () => {
      // With `herokuapp.com` removed, it is the registrable domain of every host under
      // it, so `mine.herokuapp.com` and `other.herokuapp.com` are one site.
      const scoped = new CookieJar({
        publicSuffixes: { remove: ['herokuapp.com'] },
      });

      scoped.parseSetCookieHeader('a=1; Path=/', 'https://mine.herokuapp.com/');
      scoped.parseSetCookieHeader(
        'b=2; Path=/',
        'https://other.herokuapp.com/',
      );
      scoped.parseSetCookieHeader(
        'shared=heroku; Domain=herokuapp.com; Path=/',
        'https://mine.herokuapp.com/',
      );
      scoped.parseSetCookieHeader('c=3; Path=/', 'https://example.com/');

      expect(scoped.clear('mine.herokuapp.com', 'domain')).toBe(3);
      expect(scoped.getStoredDomains()).toEqual([
        { domain: 'example.com', count: 1 },
      ]);
    });

    test('clear(host, domain) with co.uk removed clears every co.uk site', () => {
      const scoped = new CookieJar({ publicSuffixes: { remove: ['co.uk'] } });

      scoped.parseSetCookieHeader('x=1; Path=/', 'https://www.x.co.uk/');
      scoped.parseSetCookieHeader('y=2; Path=/', 'https://y.co.uk/');
      scoped.parseSetCookieHeader(
        'shared=couk; Domain=co.uk; Path=/',
        'https://y.co.uk/',
      );
      scoped.parseSetCookieHeader('z=3; Path=/', 'https://z.org.uk/');

      expect(scoped.clear('x.co.uk', 'domain')).toBe(3);
      expect(scoped.getStoredDomains()).toEqual([
        { domain: 'z.org.uk', count: 1 },
      ]);
    });

    test('clear(host, ...) no-ops when host has no cookies', () => {
      expect(() => jar.clear('example.com', 'hostname')).not.toThrow();
      expect(() => jar.clear('example.com', 'domain')).not.toThrow();
    });
  });

  describe('toJSON / fromJSON', () => {
    test('round-trips cookies through serialization', () => {
      jar.setCookie({
        name: 'session',
        value: 'abc',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });

      const data = jar.toJSON();
      const jar2 = new CookieJar();
      jar2.fromJSON(data);

      expect(jar2.getCookieFor('session', 'https://example.com')?.value).toBe(
        'abc',
      );
    });

    test('normalizes a leading-dot domain restored from another jar', () => {
      const restored = jar.fromJSON({
        cookies: [
          {
            name: 'session',
            value: 'abc',
            domain: '.example.com',
            path: '/',
            createdAt: Date.now(),
          },
        ],
      });

      expect(restored).toBe(1);
      expect(jar.getAllCookies()[0]?.domain).toBe('example.com');
      expect(jar.getCookieFor('session', 'https://example.com')?.value).toBe(
        'abc',
      );
      expect(
        jar.getCookieFor('session', 'https://api.example.com')?.value,
      ).toBe('abc');
    });

    test('restores leading-dot local and IPv6 domains in canonical form', () => {
      const restored = jar.fromJSON({
        cookies: [
          {
            name: 'local',
            value: 'one',
            domain: '.localhost',
            path: '/',
            createdAt: Date.now(),
          },
          {
            name: 'ip',
            value: 'two',
            domain: '.[::1]',
            path: '/',
            createdAt: Date.now(),
          },
        ],
      });

      expect(restored).toBe(2);
      expect(jar.getCookieFor('local', 'http://localhost')?.value).toBe('one');
      expect(jar.getCookieFor('ip', 'http://[::1]')?.value).toBe('two');
    });

    test('returns how many cookies were restored, so a short restore is visible', () => {
      // `setCookie` refuses a cookie with a missing or invalid domain and says so by
      // returning `false`; `fromJSON` counts those answers, so a persisted jar that comes
      // back short says so.
      const jar2 = new CookieJar();

      const restored = jar2.fromJSON({
        cookies: [
          {
            name: 'good',
            value: '1',
            domain: 'example.com',
            path: '/',
            createdAt: Date.now(),
          },
          {
            name: 'bad',
            value: '2',
            domain: '',
            path: '/',
            createdAt: Date.now(),
          },
          {
            name: 'also-good',
            value: '3',
            domain: 'example.com',
            path: '/',
            createdAt: Date.now(),
          },
        ],
      });

      expect(restored).toBe(2);
      expect(jar2.getCookieFor('good', 'https://example.com')?.value).toBe('1');
      expect(jar2.getCookieFor('bad', 'https://example.com')).toBeUndefined();
    });

    test('leaves the jar as it was when the payload is unusable', () => {
      // `fromJSON` cleared first and validated as it went, so a bad payload emptied the
      // jar and then threw - a failed restore that also lost what was there.
      jar.setCookie({
        name: 'keep',
        value: 'me',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });

      expect(() =>
        jar.fromJSON({} as unknown as Parameters<CookieJar['fromJSON']>[0]),
      ).toThrow(TypeError);
      expect(() =>
        jar.fromJSON({
          cookies: [null],
        } as unknown as Parameters<CookieJar['fromJSON']>[0]),
      ).toThrow(TypeError);

      expect(jar.getCookieFor('keep', 'https://example.com')?.value).toBe('me');
    });

    test("does not write into the caller's cookies", () => {
      // A frozen cookie, or one the caller keeps: `expires` was re-hydrated in place.
      const raw = Object.freeze({
        name: 'frozen',
        value: 'x',
        domain: 'example.com',
        path: '/',
        expires: new Date(Date.now() + 10_000).toISOString(),
        createdAt: Date.now(),
      });

      const restored = jar.fromJSON({
        cookies: [raw],
      } as unknown as Parameters<CookieJar['fromJSON']>[0]);

      expect(restored).toBe(1);
      expect(typeof raw.expires).toBe('string');
      expect(
        jar.getCookieFor('frozen', 'https://example.com')?.expires,
      ).toBeInstanceOf(Date);
    });

    test('returns zero for an empty payload', () => {
      expect(new CookieJar().fromJSON({ cookies: [] })).toBe(0);
    });

    test('refuses a cookie whose expires cannot be read as a date', () => {
      // `new Date('garbage')` is an `Invalid Date`: truthy, with a `getTime()` of `NaN`.
      // `isExpired` compared `now > NaN`, found it never true, and the cookie was sent
      // for the life of the jar and never purged - one corrupt date in a persisted jar
      // made an immortal cookie.
      const base = {
        value: 'x',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      };

      const restored = jar.fromJSON({
        cookies: [
          { ...base, name: 'garbage', expires: 'not-a-date' },
          { ...base, name: 'invalid-date', expires: new Date('nope') },
          { ...base, name: 'kept', expires: new Date(Date.now() + 10_000) },
        ],
      } as unknown as Parameters<CookieJar['fromJSON']>[0]);

      expect(restored).toBe(1);
      expect(
        jar.getCookieFor('garbage', 'https://example.com'),
      ).toBeUndefined();
      expect(
        jar.getCookieFor('invalid-date', 'https://example.com'),
      ).toBeUndefined();
      expect(jar.getCookieFor('kept', 'https://example.com')?.value).toBe('x');
      expect(jar.clearExpiredCookies()).toBe(0);
    });

    test('refuses a cookie whose maxAge or createdAt is not a finite number', () => {
      // The other half of the expiry model. `isExpired` prefers `maxAge` and computes
      // `createdAt + maxAge * 1000`; one non-numeric field made that `NaN`, `now > NaN`
      // was never true, and the cookie was immortal - a sound `expires` beside it did
      // not help, since `maxAge` is checked first.
      const base = {
        value: 'x',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      };

      const restored = jar.fromJSON({
        cookies: [
          { ...base, name: 'string-max-age', maxAge: 'not-a-number' },
          { ...base, name: 'nan-max-age', maxAge: Number.NaN },
          {
            ...base,
            name: 'infinite-max-age',
            maxAge: Number.POSITIVE_INFINITY,
          },
          {
            ...base,
            name: 'string-created-at',
            maxAge: 60,
            createdAt: 'yesterday',
          },
          { ...base, name: 'object-created-at', maxAge: 60, createdAt: {} },
          // Refused before it is held to now: `Math.min` would read the string as its
          // number and the infinity as now.
          { ...base, name: 'numeric-string-created-at', createdAt: '5' },
          {
            ...base,
            name: 'infinite-created-at',
            createdAt: Number.POSITIVE_INFINITY,
          },
          {
            ...base,
            name: 'masked-expires',
            maxAge: 'nope',
            expires: new Date(Date.now() + 10_000),
          },
          { ...base, name: 'kept', maxAge: 60 },
        ],
      } as unknown as Parameters<CookieJar['fromJSON']>[0]);

      expect(restored).toBe(1);

      for (const name of [
        'string-max-age',
        'nan-max-age',
        'infinite-max-age',
        'string-created-at',
        'object-created-at',
        'numeric-string-created-at',
        'infinite-created-at',
        'masked-expires',
      ]) {
        expect(jar.getCookieFor(name, 'https://example.com')).toBeUndefined();
      }

      expect(jar.getCookieFor('kept', 'https://example.com')?.value).toBe('x');
      expect(jar.getAllCookies()).toHaveLength(1);
      expect(jar.clearExpiredCookies()).toBe(0);
    });

    test('reads a null maxAge as absent, and refuses a maxAge with no createdAt', () => {
      const base = { value: 'x', domain: 'example.com', path: '/' };
      const before = Date.now();

      const restored = jar.fromJSON({
        cookies: [
          { ...base, name: 'null-max-age', maxAge: null, createdAt: before },
          { ...base, name: 'null-created-at', maxAge: 60, createdAt: null },
          { ...base, name: 'no-created-at', maxAge: 60 },
          { ...base, name: 'session', createdAt: null },
        ],
      } as unknown as Parameters<CookieJar['fromJSON']>[0]);

      expect(restored).toBe(2);

      const nullMaxAge = jar.getCookieFor(
        'null-max-age',
        'https://example.com',
      );
      expect(nullMaxAge).toBeDefined();
      expect('maxAge' in (nullMaxAge ?? {})).toBe(false);

      expect(jar.getAllCookies().map((cookie) => cookie.name)).toEqual([
        'null-max-age',
        'session',
      ]);
      expect(jar.clearExpiredCookies()).toBe(0);
    });

    test('setCookie refuses a null createdAt, which only fromJSON reads as absent', () => {
      const base = { value: 'x', domain: 'example.com', path: '/' };
      jar.setCookie({ ...base, name: 'id', value: 'kept' });

      expect(
        jar.setCookie({ ...base, name: 'id', createdAt: null } as never),
      ).toBe(false);
      expect(jar.getCookieFor('id', 'https://example.com')?.value).toBe('kept');
    });

    test('reads a null or absent expires as no expiry and a number as epoch milliseconds', () => {
      // `JSON.stringify` writes `null` for an `Invalid Date`.
      const base = {
        value: 'x',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      };
      const future = Date.now() + 60_000;

      const restored = jar.fromJSON({
        cookies: [
          { ...base, name: 'nulled', expires: null },
          { ...base, name: 'absent' },
          { ...base, name: 'epoch', expires: future },
          // 1970 is in the past, so this one is not restored rather than kept immortal.
          { ...base, name: 'zero', expires: 0 },
        ],
      } as unknown as Parameters<CookieJar['fromJSON']>[0]);

      expect(restored).toBe(3);

      const nulled = jar.getCookieFor('nulled', 'https://example.com');
      expect(nulled).toBeDefined();
      expect('expires' in (nulled ?? {})).toBe(false);
      expect(jar.getCookieFor('absent', 'https://example.com')).toBeDefined();
      expect(
        jar.getCookieFor('epoch', 'https://example.com')?.expires?.getTime(),
      ).toBe(future);
      expect(jar.getCookieFor('zero', 'https://example.com')).toBeUndefined();
    });

    test('re-hydrates Date objects from JSON strings', () => {
      const expires = new Date(Date.now() + 10_000);
      jar.setCookie({
        name: 'dated',
        value: 'x',
        domain: 'example.com',
        path: '/',
        expires,
        createdAt: Date.now(),
      });

      const data = jar.toJSON();
      // Simulate JSON round-trip (stringify → parse converts Date to string)
      const parsed = JSON.parse(JSON.stringify(data));
      const jar2 = new CookieJar();
      jar2.fromJSON(parsed);

      const cookie = jar2.getCookieFor('dated', 'https://example.com');
      expect(cookie?.expires).toBeInstanceOf(Date);
    });
  });

  describe('sharing across clients', () => {
    test('two jars are independent by default', () => {
      const jar2 = new CookieJar();
      jar.setCookie({
        name: 'x',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(jar2.getCookieFor('x', 'https://example.com')).toBeUndefined();
    });

    test('same jar instance shared reflects changes', () => {
      const shared = new CookieJar();
      shared.setCookie({
        name: 'auth',
        value: 'token',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
      });
      expect(shared.getCookieFor('auth', 'https://example.com')?.value).toBe(
        'token',
      );
    });
  });
});

test('expired secure cookies do not block insecure replacement', () => {
  const jar = new CookieJar();
  jar.parseSetCookieHeader(
    'session=secure; Secure; Max-Age=1; Path=/',
    'https://example.com/',
  );
  const clock = Date.now;
  Date.now = () => clock() + 2000;
  try {
    jar.parseSetCookieHeader('session=http; Path=/', 'http://example.com/');
    expect(jar.getCookieHeaderString('http://example.com/')).toBe(
      'session=http',
    );
  } finally {
    Date.now = clock;
  }
});

test('IPv6 domains use a shared canonical form for programmatic, header and restored cookies', () => {
  const jar = new CookieJar();
  expect(
    jar.setCookie({ name: 'a', value: '1', domain: '0:0:0:0:0:0:0:1' }),
  ).toBe(true);
  jar.parseSetCookieHeader('b=2; Domain=[::1]; Path=/', 'http://[::1]/');
  // An address names itself in `Domain=` only as the URL writes it, as browsers read it.
  jar.parseSetCookieHeader(
    'x=9; Domain=0:0:0:0:0:0:0:1; Path=/',
    'http://[::1]/',
  );
  expect(jar.getCookieHeaderString('http://[::1]/')).toBe('a=1; b=2');
  jar.fromJSON({
    cookies: [
      {
        name: 'c',
        value: '3',
        domain: '[0:0:0:0:0:0:0:1]',
        createdAt: Date.now(),
      },
    ],
  });
  expect(jar.getAllCookies().map((cookie) => cookie.domain)).toEqual(['::1']);
  expect(jar.getCookieHeaderString('http://[::1]/')).toBe('c=3');
});

test('nested private suffix tenants cannot set or delete parent-domain cookies', () => {
  const jar = new CookieJar();
  jar.parseSetCookieHeader(
    'session=trusted; Domain=amazonaws.com; Path=/',
    'https://www.amazonaws.com/',
  );
  for (const header of [
    'session=attacker; Domain=amazonaws.com; Path=/',
    'session=; Domain=amazonaws.com; Path=/; Max-Age=0',
  ]) {
    jar.parseSetCookieHeader(header, 'https://attacker.s3.amazonaws.com/');
    expect(jar.getCookieHeaderString('https://www.amazonaws.com/')).toBe(
      'session=trusted',
    );
  }
  jar.parseSetCookieHeader(
    'tenant=ok; Domain=attacker.s3.amazonaws.com; Path=/',
    'https://attacker.s3.amazonaws.com/',
  );
  expect(
    jar
      .getCookieHeaderString('https://sub.attacker.s3.amazonaws.com/')
      .split('; ')
      .sort(),
  ).toEqual(['session=trusted', 'tenant=ok']);
});

test.each(['gov.uk', 'com'])(
  'public suffix host %s can store host-only cookies',
  (host) => {
    const jar = new CookieJar();
    jar.parseSetCookieHeader('a=1; Path=/', `https://${host}/`);
    jar.parseSetCookieHeader(`b=2; Domain=${host}; Path=/`, `https://${host}/`);
    expect(jar.getCookieHeaderString(`https://${host}/`)).toBe('a=1; b=2');
    expect(jar.getCookieHeaderString(`https://child.${host}/`)).toBe('');
  },
);

test('unrelated suffix overrides do not widen exception-domain cookies', () => {
  const jar = new CookieJar({ publicSuffixes: { add: ['corp.internal'] } });
  jar.parseSetCookieHeader(
    'bad=x; Domain=kawasaki.jp; Path=/',
    'https://city.kawasaki.jp/',
  );
  expect(jar.getAllCookies()).toEqual([]);
  expect(jar.getCookieHeaderString('https://kawasaki.jp/')).toBe('');
  jar.parseSetCookieHeader(
    'good=x; Domain=city.kawasaki.jp; Path=/',
    'https://city.kawasaki.jp/',
  );
  expect(jar.getCookieHeaderString('https://www.city.kawasaki.jp/')).toBe(
    'good=x',
  );
});

test('sends parent-domain cookies below nested private suffixes without widening host-only cookies', () => {
  const jar = new CookieJar();
  jar.parseSetCookieHeader(
    'parent=yes; Domain=amazonaws.com; Path=/',
    'https://www.amazonaws.com/',
  );
  jar.parseSetCookieHeader('host=only; Path=/', 'https://amazonaws.com/');
  expect(jar.getCookieHeaderString('https://bucket.s3.amazonaws.com/')).toBe(
    'parent=yes',
  );
  expect(jar.getCookieHeaderString('https://unrelated.example/')).toBe('');
});

test.each([false, true])(
  'a Secure cookie is protected across nested suffix sites (isWide=%s)',
  (isWide) => {
    const jar = new CookieJar();
    jar.parseSetCookieHeader(
      isWide
        ? 'session=secure; Secure; Domain=amazonaws.com; Path=/'
        : 'session=secure; Secure; Path=/',
      isWide ? 'https://amazonaws.com/' : 'https://x.s3.amazonaws.com/',
    );
    jar.parseSetCookieHeader(
      isWide
        ? 'session=plain; Path=/'
        : 'session=plain; Domain=amazonaws.com; Path=/',
      isWide ? 'http://x.s3.amazonaws.com/' : 'http://amazonaws.com/',
    );
    expect(jar.getCookieHeaderString('https://x.s3.amazonaws.com/')).toBe(
      'session=secure',
    );
  },
);

describe('CookieJar - accepting and expiring cookies', () => {
  test('a cookie a header cannot carry is refused, so the host keeps its other cookies', () => {
    const jar = new CookieJar();
    expect(
      jar.setCookie({ name: 'pref', value: 'café→x', domain: '127.0.0.1' }),
    ).toBe(false);
    jar.setCookie({ name: 'session', value: 'abc', domain: '127.0.0.1' });

    expect(jar.getCookieHeaderString('http://127.0.0.1/')).toBe('session=abc');
  });

  test('a single-label host with an underscore keeps its cookies', () => {
    const jar = new CookieJar();
    jar.parseSetCookieHeader('a=1', 'http://my_service/');

    expect(jar.getCookieHeaderString('http://my_service/')).toBe('a=1');
  });

  test('Expires is read with the RFC 6265 cookie-date algorithm', () => {
    const jar = new CookieJar();
    const inAnHour = new Date(Date.now() + 3_600_000);
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ];
    const pad = (n: number) => String(n).padStart(2, '0');
    // asctime form, no zone: read as UTC.
    const asctime = `${days[inAnHour.getUTCDay()]} ${months[inAnHour.getUTCMonth()]} ${pad(inAnHour.getUTCDate())} ${pad(inAnHour.getUTCHours())}:${pad(inAnHour.getUTCMinutes())}:${pad(inAnHour.getUTCSeconds())} ${inAnHour.getUTCFullYear()}`;
    jar.parseSetCookieHeader(`a=1; Expires=${asctime}`, 'http://example.com/');
    const stored = jar.getAllCookies().find((cookie) => cookie.name === 'a');
    expect(stored?.expires?.getTime()).toBe(
      Math.floor(inAnHour.getTime() / 1000) * 1000,
    );

    // Not a cookie-date at all: the attribute is ignored, a session cookie stored.
    jar.parseSetCookieHeader('b=1; Expires=0', 'http://example.com/');
    expect(jar.getCookieHeaderString('http://example.com/')).toContain('b=1');

    // A two-digit year below 70 is 20xx.
    jar.parseSetCookieHeader(
      'c=1; Expires=Wed, 01 Jan 69 00:00:00 GMT',
      'http://example.com/',
    );
    expect(
      jar.getAllCookies().find((cookie) => cookie.name === 'c')?.expires,
    ).toBeDefined();
    expect(jar.getCookieHeaderString('http://example.com/')).toContain('c=1');
  });

  test('a cookie lifetime is capped at 400 days, and an oversized cookie is ignored', () => {
    const jar = new CookieJar();
    jar.parseSetCookieHeader('a=1; Max-Age=2000000000', 'http://example.com/');
    jar.parseSetCookieHeader(
      'b=1; Expires=Fri, 01 Jan 2100 00:00:00 GMT',
      'http://example.com/',
    );
    const cap = 400 * 24 * 60 * 60;
    const a = jar.getAllCookies().find((cookie) => cookie.name === 'a');
    const b = jar.getAllCookies().find((cookie) => cookie.name === 'b');
    expect(a?.maxAge).toBe(cap);
    expect(b?.expires?.getTime()).toBeLessThanOrEqual(Date.now() + cap * 1000);

    jar.parseSetCookieHeader(`big=${'x'.repeat(5000)}`, 'http://example.com/');
    expect(jar.getAllCookies().some((cookie) => cookie.name === 'big')).toBe(
      false,
    );
  });

  test('setCookie() and fromJSON() refuse a name and value past 4096 characters, as a Set-Cookie is refused', () => {
    const jar = new CookieJar();
    const cookie = (value: string) => ({
      name: 'big',
      value,
      domain: 'example.com',
      path: '/',
      createdAt: Date.now(),
    });

    expect(jar.setCookie(cookie('x'.repeat(4093)))).toBe(true);
    expect(jar.setCookie(cookie('x'.repeat(4094)))).toBe(false);
    expect(jar.getCookieHeaderString('http://example.com/')).toBe(
      `big=${'x'.repeat(4093)}`,
    );

    const restored = new CookieJar();
    expect(
      restored.fromJSON({
        cookies: [cookie('x'.repeat(4094)), { ...cookie('1'), name: 'ok' }],
      }),
    ).toBe(1);
    expect(restored.getCookieHeaderString('http://example.com/')).toBe('ok=1');
  });

  test('a domain cookie for a public suffix given to fromJSON() is the cookie a Set-Cookie from that host replaces and deletes', () => {
    // Saved by a jar that did not list `corp.internal`, restored into one that does.
    const jar = new CookieJar({ publicSuffixes: { add: ['corp.internal'] } });
    const restored = jar.fromJSON({
      cookies: [
        {
          name: 'session',
          value: 'old',
          domain: 'corp.internal',
          path: '/',
          hostOnly: false,
          createdAt: Date.now() - 1000,
        },
      ],
    });

    expect(restored).toBe(1);
    expect(jar.getAllCookies()[0]?.hostOnly).toBe(true);

    jar.parseSetCookieHeader(
      'session=new; Domain=corp.internal; Path=/',
      'https://corp.internal/',
    );
    expect(jar.getCookieHeaderString('https://corp.internal/')).toBe(
      'session=new',
    );

    jar.parseSetCookieHeader(
      'session=; Domain=corp.internal; Path=/; Max-Age=0',
      'https://corp.internal/',
    );
    expect(jar.getCookieHeaderString('https://corp.internal/')).toBe('');
    expect(jar.getAllCookies()).toEqual([]);
  });

  test('an already-expired cookie given to setCookie() deletes its stored twin, as an expired Set-Cookie does, and fromJSON() leaves one out of its count', () => {
    const jar = new CookieJar();
    const cookie = (fields: Partial<Cookie>): Cookie => ({
      name: 'a',
      value: '1',
      domain: 'example.com',
      path: '/',
      createdAt: Date.now(),
      ...fields,
    });

    expect(jar.setCookie(cookie({}))).toBe(true);
    expect(jar.setCookie(cookie({ maxAge: 0 }))).toBe(false);
    expect(jar.getAllCookies()).toEqual([]);
    expect(jar.getStoredDomains()).toEqual([]);

    expect(jar.setCookie(cookie({}))).toBe(true);
    expect(
      jar.setCookie(cookie({ expires: new Date(Date.now() - 1000) })),
    ).toBe(false);
    expect(jar.getAllCookies()).toEqual([]);

    // Counted out of what `fromJSON` restored, so a caller comparing the count with
    // `data.cookies.length` sees the loss.
    expect(
      jar.fromJSON({
        cookies: [
          cookie({ name: 'gone', maxAge: 1, createdAt: Date.now() - 5000 }),
          cookie({ name: 'kept' }),
        ],
      }),
    ).toBe(1);
    expect(jar.getAllCookies().map((c) => c.name)).toEqual(['kept']);
  });

  test('a cookie name with a space or tab inside it is kept, as RFC 6265bis keeps it', () => {
    const jar = new CookieJar();
    jar.parseSetCookieHeader('my cookie=1', 'https://example.com/');
    jar.parseSetCookieHeader('tab\tname=2', 'https://example.com/');

    expect(
      jar.setCookie({
        name: 'set by hand',
        value: '3',
        domain: 'example.com',
        hostOnly: true,
        path: '/',
      }),
    ).toBe(true);
    expect(jar.getCookieHeaderString('https://example.com/')).toBe(
      'my cookie=1; tab\tname=2; set by hand=3',
    );
  });

  test('fromJSON() counts the cookies the jar holds once restored, not each entry it stored', () => {
    const jar = new CookieJar();
    const cookie = (
      name: string,
      value: string,
      fields: Partial<Cookie> = {},
    ) => ({
      name,
      value,
      domain: 'example.com',
      path: '/',
      createdAt: Date.now(),
      ...fields,
    });

    // `a` is replaced and then deleted by an expired entry of the same identity; the
    // second `b` replaces the first.
    expect(
      jar.fromJSON({
        cookies: [
          cookie('a', '1'),
          cookie('a', '2', { maxAge: -1 }),
          cookie('b', '1'),
          cookie('b', '2'),
        ],
      }),
    ).toBe(1);
    expect(jar.getAllCookies().map((c) => [c.name, c.value])).toEqual([
      ['b', '2'],
    ]);
  });

  test('fromJSON() applies entries of one identity in payload order, however recently each was used', () => {
    const now = Date.now();
    const cookie = (value: string, lastAccessedAt: number, fields = {}) => ({
      name: 'sid',
      value,
      domain: 'example.com',
      path: '/',
      createdAt: now - 10_000,
      lastAccessedAt,
      ...fields,
    });

    // A later replacement used less recently than the entry it replaces still replaces it.
    const replaced = new CookieJar();

    expect(
      replaced.fromJSON({
        cookies: [cookie('old', now - 1000), cookie('new', now - 4000)],
      }),
    ).toBe(1);
    expect(replaced.getAllCookies().map((c) => c.value)).toEqual(['new']);

    // A later expired entry - a logout - deletes it, used less recently or not.
    for (const deletion of [
      cookie('', now - 4000, { expires: new Date(now - 1000) }),
      cookie('', now - 4000, { maxAge: 0 }),
    ]) {
      const loggedOut = new CookieJar();

      expect(
        loggedOut.fromJSON({ cookies: [cookie('live', now - 1000), deletion] }),
      ).toBe(0);
      expect(loggedOut.getCookieHeaderString('https://example.com/')).toBe('');
    }
  });

  test('a leading full stop that maps to a dot is refused, as only a written leading dot is dropped', () => {
    const jar = new CookieJar();
    const cookie = (domain: string) => ({
      name: 'a',
      value: '1',
      domain,
      path: '/',
    });

    for (const stop of ['\u3002', '\uFF0E', '\uFF61']) {
      expect(jar.setCookie(cookie(`${stop}example.com`))).toBe(false);
    }

    expect(jar.setCookie(cookie('.example.com'))).toBe(true);
    // Between labels and at the end a mapped full stop is a dot, as the URL parser maps it.
    expect(jar.setCookie(cookie('example\u3002com'))).toBe(true);
    expect(jar.getStoredDomains()).toEqual([
      { domain: 'example.com', count: 1 },
    ]);
  });

  test('setCookie() and fromJSON() refuse a path that is not a string, rather than widening it to /', () => {
    const jar = new CookieJar();
    const cookie = (path: unknown) =>
      ({
        name: 'admin',
        value: '1',
        domain: 'example.com',
        path,
        createdAt: Date.now(),
      }) as Cookie;

    for (const path of [42, true, {}, ['/']]) {
      expect(jar.setCookie(cookie(path))).toBe(false);
    }

    expect(jar.getAllCookies()).toEqual([]);

    // `fromJSON` reads a `null` one as absent, the default path.
    expect(
      jar.fromJSON({
        cookies: [cookie(42), { ...cookie(null), name: 'kept' }],
      }),
    ).toBe(1);
    expect(jar.getAllCookies().map((c) => [c.name, c.path])).toEqual([
      ['kept', '/'],
    ]);
  });

  test('setCookie() and fromJSON() refuse a sameSite a Set-Cookie cannot store', () => {
    const jar = new CookieJar();
    const cookie = (sameSite: unknown) =>
      ({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
        sameSite,
      }) as Cookie;

    for (const sameSite of ['bogus', 'lax', '', null, 1]) {
      expect(jar.setCookie(cookie(sameSite))).toBe(false);
    }

    // `fromJSON` reads a `null` one as absent, as it reads a `null` flag.
    expect(
      jar.fromJSON({
        cookies: [
          cookie('bogus'),
          cookie('Lax'),
          { ...cookie(null), name: 'b' },
        ],
      }),
    ).toBe(2);
    expect(
      jar.getAllCookies().map((c) => [c.name, 'sameSite' in c, c.sameSite]),
    ).toEqual([
      ['a', true, 'Lax'],
      ['b', false, undefined],
    ]);
  });

  test('setCookie() stores the cookie fields alone, not the rest of the object it is given', () => {
    const jar = new CookieJar();
    const extra = { big: 'x'.repeat(1000) };

    expect(
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        createdAt: Date.now(),
        httpOnly: true,
        extra,
      } as Cookie),
    ).toBe(true);

    const [stored] = jar.getAllCookies();
    expect(stored).toBeDefined();
    expect(Object.keys(stored ?? {}).sort()).toEqual([
      'createdAt',
      'domain',
      'httpOnly',
      'name',
      'path',
      'value',
    ]);
  });
});

test('a host with a hyphen at a label edge keeps its cookies', () => {
  const jar = new CookieJar();
  jar.parseSetCookieHeader('sid=abc; Path=/', 'http://-edge.example.com/');
  jar.parseSetCookieHeader('a=1', 'http://edge-.internal/');

  expect(jar.getCookieHeaderString('http://-edge.example.com/')).toBe(
    'sid=abc',
  );
  expect(jar.getCookieHeaderString('http://edge-.internal/')).toBe('a=1');
});

test('an edge-hyphen host keeps its Domain cookies and is cleared with its domain', () => {
  const jar = new CookieJar();
  jar.parseSetCookieHeader(
    'edge=1; Domain=example.com',
    'https://-edge.example.com/',
  );
  jar.parseSetCookieHeader('a=1', 'https://-edge.example.com/');

  expect(jar.getCookieHeaderString('https://www.example.com/')).toBe('edge=1');

  jar.clear('example.com', 'domain');
  expect(jar.getAllCookies()).toEqual([]);
});

test('an edge-hyphen host whose stand-in would read as a public suffix still gets its real site', () => {
  const jar = new CookieJar();
  jar.parseSetCookieHeader('t=1; Domain=prgmr.com', 'https://a.-en.prgmr.com/');

  expect(jar.getCookieHeaderString('https://www.prgmr.com/')).toBe('t=1');
});

// RFC 6265bis §5.1.2 canonicalizes a request host without removing a trailing dot (the
// URL parser keeps it), and §5.1.3 domain-matches strings as they are: `example.com.` is
// a different host from `example.com`, as browsers treat it.
describe('a request host with a leading dot', () => {
  test('is sent no cookie of the host without it, and stores none', () => {
    // The URL parser accepts `https://.example.com/`; the dot a `Domain=` may carry is
    // dropped, so read through the same normalization it would be `example.com`.
    const jar = new CookieJar();

    jar.parseSetCookieHeader(
      'sid=secret; Secure; Path=/',
      'https://example.com/',
    );
    jar.parseSetCookieHeader('planted=1; Path=/', 'https://.example.com/');
    jar.parseSetCookieHeader(
      'wide=1; Domain=example.com; Path=/',
      'https://.example.com/',
    );

    expect(jar.getCookieHeaderString('https://.example.com/')).toBe('');
    expect(jar.getCookieHeaderString('https://example.com/')).toBe(
      'sid=secret',
    );
    expect(jar.getAllCookies().map((cookie) => cookie.name)).toEqual(['sid']);
  });
});

describe('a trailing dot is part of the host', () => {
  test('a host-only cookie is not sent to the other form of its host', () => {
    const jar = new CookieJar();

    jar.parseSetCookieHeader('b=2', 'https://www.example.com/');
    jar.parseSetCookieHeader('c=3', 'https://www.example.com./');

    expect(jar.getCookieHeaderString('https://www.example.com/')).toBe('b=2');
    expect(jar.getCookieHeaderString('https://WWW.EXAMPLE.COM./')).toBe('c=3');
  });

  test('a domain cookie is not sent to trailing-dot hosts under it, nor the reverse', () => {
    const jar = new CookieJar();

    jar.parseSetCookieHeader(
      'plain=1; Domain=example.com',
      'https://www.example.com/',
    );
    jar.parseSetCookieHeader(
      'dotted=1; Domain=example.com.',
      'https://www.example.com./',
    );

    expect(jar.getCookieHeaderString('https://a.example.com/')).toBe('plain=1');
    expect(jar.getCookieHeaderString('https://example.com/')).toBe('plain=1');
    expect(jar.getCookieHeaderString('https://a.example.com./')).toBe(
      'dotted=1',
    );
    expect(jar.getCookieHeaderString('https://example.com./')).toBe('dotted=1');
    expect(jar.getStoredDomains()).toEqual([
      { domain: 'example.com', count: 1 },
      { domain: 'example.com.', count: 1 },
    ]);
  });

  test('a Domain attribute must be a suffix of the request host as written', () => {
    const jar = new CookieJar();

    // `www.example.com.` does not end in `.example.com`, and `www.example.com` does not
    // end in `.example.com.`: neither domain-matches, so both cookies are ignored.
    jar.parseSetCookieHeader(
      'a=1; Domain=example.com',
      'https://www.example.com./',
    );
    jar.parseSetCookieHeader(
      'b=1; Domain=example.com.',
      'https://www.example.com/',
    );

    expect(jar.getAllCookies()).toEqual([]);

    // A `Max-Age=0` from the other form deletes nothing.
    jar.parseSetCookieHeader('sid=1', 'https://example.com/');
    jar.parseSetCookieHeader('sid=; Max-Age=0', 'https://example.com./');

    expect(jar.getCookieHeaderString('https://example.com/')).toBe('sid=1');
  });

  test('a trailing-dot public suffix is still refused, and kept host-only for itself', () => {
    const jar = new CookieJar({ publicSuffixes: { add: ['corp.internal'] } });

    for (const [header, url] of [
      ['a=1; Domain=com.', 'https://www.example.com./'],
      ['a=1; Domain=co.uk.', 'https://www.example.co.uk./'],
      ['a=1; Domain=github.io.', 'https://evil.github.io./'],
      ['a=1; Domain=corp.internal.', 'https://evil.corp.internal./'],
      ['a=1; Domain=localhost.', 'http://evil.localhost./'],
    ]) {
      jar.parseSetCookieHeader(header, url);
    }

    expect(jar.getAllCookies()).toEqual([]);

    // Naming the request host itself is accepted host-only (RFC 6265bis §5.7), for that
    // host alone.
    jar.parseSetCookieHeader('own=1; Domain=localhost.', 'http://localhost./');
    jar.parseSetCookieHeader(
      'own=2; Domain=corp.internal.',
      'https://corp.internal./',
    );

    expect(jar.getAllCookies().map((cookie) => cookie.hostOnly)).toEqual([
      true,
      true,
    ]);
    expect(jar.getCookieHeaderString('http://localhost./')).toBe('own=1');
    expect(jar.getCookieHeaderString('http://localhost/')).toBe('');
    expect(jar.getCookieHeaderString('http://a.localhost./')).toBe('');
    expect(jar.getCookieHeaderString('https://corp.internal./')).toBe('own=2');
    expect(jar.getCookieHeaderString('https://corp.internal/')).toBe('');
    expect(jar.getCookieHeaderString('https://a.corp.internal./')).toBe('');
  });

  test('an IPv4 address with a trailing dot is no stored domain', () => {
    const jar = new CookieJar();

    // The URL parser reads `127.0.0.1.` as the address, so its cookies are the address's.
    jar.parseSetCookieHeader('host=1', 'http://127.0.0.1./');
    // An IPv4 address with a trailing dot is refused as a domain before any comparison.
    jar.parseSetCookieHeader('attr=1; Domain=127.0.0.1.', 'http://127.0.0.1/');

    expect(jar.getCookieHeaderString('http://127.0.0.1/')).toBe('host=1');
    expect(
      jar.setCookie({ name: 'set', value: '1', domain: '127.0.0.1.' }),
    ).toBe(false);
    expect(jar.getStoredDomains()).toEqual([{ domain: '127.0.0.1', count: 1 }]);
  });

  test('setCookie, fromJSON and clear keep the two forms apart', () => {
    const jar = new CookieJar();

    expect(
      jar.fromJSON({
        cookies: [
          { name: 'plain', value: '1', domain: 'example.com', createdAt: 1 },
          { name: 'dotted', value: '1', domain: 'example.com.', createdAt: 1 },
          {
            name: 'host',
            value: '1',
            domain: 'www.example.com.',
            hostOnly: true,
            createdAt: 1,
          },
        ],
      }),
    ).toBe(3);
    expect(
      jar.setCookie({ name: 'two', value: '1', domain: 'example.com..' }),
    ).toBe(false);
    expect(
      jar.setCookie({ name: 'local', value: '1', domain: 'localhost.' }),
    ).toBe(true);

    expect(jar.getCookieHeaderString('https://www.example.com/')).toBe(
      'plain=1',
    );
    expect(jar.getCookieHeaderString('https://www.example.com./')).toBe(
      'dotted=1; host=1',
    );
    expect(jar.getCookieHeaderString('http://localhost/')).toBe('');
    expect(jar.getCookieHeaderString('http://localhost./')).toBe('local=1');

    expect(jar.clear('www.example.com', 'hostname')).toBe(0);
    expect(jar.clear('www.example.com.', 'hostname')).toBe(1);
    expect(jar.clear('example.com', 'domain')).toBe(1);
    expect(jar.getCookieHeaderString('https://www.example.com./')).toBe(
      'dotted=1',
    );
    expect(jar.clear('example.com.', 'domain')).toBe(1);
    expect(jar.getStoredDomains()).toEqual([
      { domain: 'localhost.', count: 1 },
    ]);
  });

  test('a Secure cookie is left alone by its own host only', () => {
    const jar = new CookieJar();

    jar.parseSetCookieHeader('sid=secure; Secure', 'https://www.example.com./');
    // The same host over `http:` may not replace it (RFC 6265bis §5.7)...
    jar.parseSetCookieHeader('sid=plant', 'http://www.example.com./');
    // ...while the other form is another host, whose cookie is never sent beside it.
    jar.parseSetCookieHeader('sid=other', 'http://www.example.com/');

    expect(jar.getCookieHeaderString('https://www.example.com./')).toBe(
      'sid=secure',
    );
    expect(jar.getCookieHeaderString('http://www.example.com/')).toBe(
      'sid=other',
    );
  });
});

test('setCookie decides whether the cookie it replaces has expired at the time it stores', () => {
  const jar = new CookieJar();
  let clock = 1_000_000;
  const nowSpy = spyOn(Date, 'now').mockImplementation(() => clock);

  try {
    const url = 'https://example.com/';
    // `a` expires half a second after the replacement below is stored.
    jar.setCookie({
      name: 'a',
      value: '1',
      domain: 'example.com',
      path: '/',
      hostOnly: true,
      expires: new Date(1_000_700),
    });
    clock = 1_000_100;
    jar.setCookie({
      name: 'b',
      value: '1',
      domain: 'example.com',
      path: '/',
      hostOnly: true,
    });

    // A clock that moves a second on every read: a second read inside one `setCookie`
    // found the cookie it replaced already expired, and dropped its creation time.
    clock = 1_000_200;
    nowSpy.mockImplementation(() => {
      const now = clock;
      clock += 1000;
      return now;
    });
    jar.setCookie({
      name: 'a',
      value: '2',
      domain: 'example.com',
      path: '/',
      hostOnly: true,
    });

    // The replacement keeps `a`'s place, ahead of the later `b`.
    expect(jar.getCookieHeaderString(url)).toBe('a=2; b=1');
  } finally {
    nowSpy.mockRestore();
  }
});

test('a cookie past the 400-day cap is sent until the cap and purged there', () => {
  const capMS = 400 * 24 * 3600 * 1000;
  const start = Date.now();
  const jar = new CookieJar();
  const base = {
    value: '1',
    domain: 'example.com',
    path: '/',
    createdAt: start,
  };

  setSystemTime(new Date(start));
  jar.setCookie({ ...base, name: 'long', maxAge: 1e10 });
  // Too large to add to `createdAt` in milliseconds; capped, not unreadable.
  jar.setCookie({ ...base, name: 'huge', maxAge: 1e306 });
  jar.setCookie({
    ...base,
    name: 'dated',
    expires: new Date(start + 10 * 365 * 24 * 3600 * 1000),
  });

  setSystemTime(new Date(start + capMS - 1));
  expect(jar.getCookieHeaderString('https://example.com/')).toBe(
    'long=1; huge=1; dated=1',
  );
  expect(jar.clearExpiredCookies()).toBe(0);

  setSystemTime(new Date(start + capMS));
  expect(jar.getCookieHeaderString('https://example.com/')).toBe('');
  expect(jar.getAllCookies()).toEqual([]);
});

test('the 400-day cap reads a Date by its time, not a getTime it carries', () => {
  const jar = new CookieJar();
  const farFuture = new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000);
  Object.defineProperty(farFuture, 'getTime', { value: () => 0 });
  jar.setCookie({
    name: 'a',
    value: '1',
    domain: 'example.com',
    path: '/',
    hostOnly: true,
    expires: farFuture,
  });

  const [stored] = jar.getAllCookies();
  const storedTime = stored?.expires
    ? Date.prototype.getTime.call(stored.expires)
    : Number.NaN;
  expect(storedTime).toBeLessThanOrEqual(Date.now() + 400 * 24 * 3600 * 1000);
});

test("a stored cookie's expiry is the jar's own Date, not the caller's", () => {
  const capMS = 400 * 24 * 3600 * 1000;

  // Through `setCookie`, and through `fromJSON`, which stores through it.
  for (const store of [
    (jar: CookieJar, expires: Date) =>
      jar.setCookie({
        name: 'a',
        value: '1',
        domain: 'example.com',
        path: '/',
        hostOnly: true,
        expires,
      }),
    (jar: CookieJar, expires: Date) =>
      jar.fromJSON({
        cookies: [
          {
            name: 'a',
            value: '1',
            domain: 'example.com',
            path: '/',
            hostOnly: true,
            createdAt: Date.now(),
            expires,
          },
        ],
      }),
  ]) {
    const jar = new CookieJar();
    const expires = new Date(Date.now() + 3600 * 1000);
    const expected = expires.getTime();
    store(jar, expires);

    // Within the cap, so stored as given - and then moved ten years on by the caller.
    expires.setFullYear(expires.getFullYear() + 10);

    const [stored] = jar.getAllCookies();
    expect(stored?.expires).not.toBe(expires);
    expect(stored?.expires?.getTime()).toBe(expected);
    expect(jar.toJSON().cookies[0]?.expires?.getTime()).toBeLessThanOrEqual(
      Date.now() + capMS,
    );
  }
});

test('fromJSON refuses an entry it cannot read and reads a Date by its time', () => {
  const jar = new CookieJar();
  jar.setCookie({ name: 'old', value: '1', domain: 'example.com', path: '/' });
  const cookie = {
    name: 'a',
    value: '1',
    domain: 'example.com',
    path: '/',
    hostOnly: true,
    createdAt: Date.now(),
  };

  // A getter that throws is a refused entry, not an error out of the restore.
  const unreadable = { ...cookie, name: 'bad' };
  Object.defineProperty(unreadable, 'value', {
    enumerable: true,
    get() {
      throw new RangeError('boom');
    },
  });
  expect(jar.fromJSON({ cookies: [cookie, unreadable] })).toBe(1);
  expect(jar.getAllCookies().map((c) => c.name)).toEqual(['a']);

  // An element that cannot be read is a payload that cannot be read: the jar is kept.
  const entries: unknown[] = [{ ...cookie, name: 'b' }];
  Object.defineProperty(entries, 1, {
    get() {
      throw new RangeError('boom');
    },
  });
  expect(() =>
    jar.fromJSON({ cookies: entries } as Parameters<CookieJar['fromJSON']>[0]),
  ).toThrow(TypeError);
  expect(jar.getAllCookies().map((c) => c.name)).toEqual(['a']);

  // A sound `Date` whose own `getTime` answers `NaN` is restored at its real time.
  const expires = new Date(Date.now() + 3600 * 1000);
  Object.defineProperty(expires, 'getTime', { value: () => Number.NaN });
  expect(jar.fromJSON({ cookies: [{ ...cookie, expires }] })).toBe(1);
  expect(jar.getAllCookies()[0]?.expires?.getTime()).toBe(
    Date.prototype.getTime.call(expires),
  );
  expect(jar.getCookieHeaderString('https://example.com/')).toBe('a=1');
});

test('a host the URL parser accepts keeps its cookies, within its own site', () => {
  const jar = new CookieJar();
  const url = 'http://a!b.example.com/';

  jar.parseSetCookieHeader('own=1', url);
  expect(jar.getCookieHeaderString(url)).toBe('own=1');
  expect(jar.getCookieHeaderString('http://example.com/')).toBe('');

  jar.parseSetCookieHeader('shared=1; Domain=example.com', url);
  expect(jar.getCookieHeaderString('http://example.com/')).toBe('shared=1');

  jar.parseSetCookieHeader('wide=1; Domain=com', 'http://a!b.com/');
  expect(jar.getCookieHeaderString('http://other.com/')).toBe('');

  jar.parseSetCookieHeader('site=1; Domain=a!b.com', 'http://x.a!b.com/');
  expect(jar.getCookieHeaderString('http://a!b.com/')).toBe('site=1');
  expect(jar.getCookieHeaderString('http://other.com/')).toBe('');

  expect(
    jar.setCookie({ name: 'a', value: '1', domain: 'a b.test', path: '/' }),
  ).toBe(false);
  expect(
    jar.setCookie({ name: 'a', value: '1', domain: 'a/b.test', path: '/' }),
  ).toBe(false);

  jar.parseSetCookieHeader(
    'bracket=1; Domain=[example.com]',
    'http://example.com/',
  );
  expect(jar.getCookieHeaderString('http://www.example.com/')).not.toContain(
    'bracket',
  );
});

test('a nameless Set-Cookie keeps the = in its value, as browsers do', () => {
  const url = 'https://example.com/';
  const read = (...lines: string[]): string => {
    const jar = new CookieJar();

    for (const line of lines) {
      jar.parseSetCookieHeader(line, url);
    }

    return jar.getCookieHeaderString(url);
  };

  expect(read('=test=2')).toBe('test=2');
  expect(read('===test=2b')).toBe('==test=2b');
  expect(read('=test=11', 'test11')).toBe('test11');
  expect(read('=__Secure-abc=123', '=__HoSt-abc=123')).toBe('');
  expect(read('=__Http-abc=123', '=__host-http-abc=123')).toBe('');

  const jar = new CookieJar();
  const base = { name: '', domain: 'example.com', path: '/' };
  expect(jar.setCookie({ ...base, value: ' __Host-sid=evil' })).toBe(false);
  expect(jar.setCookie({ ...base, value: '\t__Secure-sid=evil' })).toBe(false);
  expect(jar.setCookie({ ...base, value: '__Http-sid=evil' })).toBe(false);
  expect(jar.setCookie({ ...base, value: '__Host-Http-sid=evil' })).toBe(false);
});

test('a nameless cookie from http cannot shadow a Secure cookie by the name its value spells', () => {
  const sent = (line: string): string => {
    const jar = new CookieJar();
    jar.parseSetCookieHeader('sid=secret; Secure', 'https://example.com/');
    jar.parseSetCookieHeader(line, 'http://example.com/');
    return jar.getCookieHeaderString('https://example.com/');
  };

  for (const line of ['=sid=evil', '= sid =evil', 'sid', '=sid']) {
    expect(sent(line)).toBe('sid=secret');
  }

  expect(sent('=other=fine')).toBe('sid=secret; other=fine');

  // The other way round: a named cookie beside a Secure nameless one spelling its name.
  for (const secure of ['=sid=good; Secure', 'sid; Secure']) {
    const jar = new CookieJar();
    jar.parseSetCookieHeader(secure, 'https://example.com/');
    jar.parseSetCookieHeader('sid=evil', 'http://example.com/');
    expect(jar.getCookieHeaderString('https://example.com/')).not.toContain(
      'evil',
    );
  }
});

test('a nameless cookie set before a Secure cookie of the name it spells can still be deleted from http', () => {
  const jar = new CookieJar();
  jar.parseSetCookieHeader('=sid=old', 'http://example.com/');
  jar.parseSetCookieHeader('sid=good; Secure', 'https://example.com/');
  jar.parseSetCookieHeader('=sid; Max-Age=0', 'http://example.com/');

  expect(jar.getCookieHeaderString('https://example.com/')).toBe('sid=good');
});

test('a value with a space or tab at its edge is refused, as such a name is', () => {
  const jar = new CookieJar();
  const base = { name: 'a', domain: 'example.com', path: '/' };

  for (const value of [' 1', '1 ', '\t1', '1\t', ' ']) {
    expect(jar.setCookie({ ...base, value })).toBe(false);
    expect(jar.setCookie({ ...base, name: '', value })).toBe(false);
  }

  expect(jar.fromJSON({ cookies: [{ ...base, value: ' 1 ' }] } as never)).toBe(
    0,
  );
  expect(jar.setCookie({ ...base, value: '1 2' })).toBe(true);
  expect(jar.getCookieHeaderString('https://example.com/')).toBe('a=1 2');
});

test('fromJSON reads a maxAge of zero with no createdAt as expired, deleting its twin', () => {
  const jar = new CookieJar();
  const base = { name: 'a', domain: 'example.com', path: '/' };

  expect(
    jar.fromJSON({
      cookies: [
        { ...base, value: '1', createdAt: Date.now() },
        { ...base, value: '2', maxAge: 0 },
      ],
    } as unknown as Parameters<CookieJar['fromJSON']>[0]),
  ).toBe(0);
});

test('fromJSON refuses an expires that is not a date, string or number, and keeps the earlier entry', () => {
  const jar = new CookieJar();
  const base = {
    name: 'a',
    value: '1',
    domain: 'example.com',
    path: '/',
    createdAt: Date.now(),
  };

  for (const expires of [true, false, [2030], { valueOf: () => 1 }]) {
    expect(
      jar.fromJSON({
        cookies: [base, { ...base, value: '2', expires }],
      } as unknown as Parameters<CookieJar['fromJSON']>[0]),
    ).toBe(1);
    expect(jar.getCookieHeaderString('https://example.com/')).toBe('a=1');
  }
});

test('fromJSON refuses a payload whose cookies cannot be read', () => {
  const jar = new CookieJar();
  jar.setCookie({ name: 'old', value: '1', domain: 'example.com', path: '/' });
  const data = {
    get cookies(): never {
      throw new RangeError('boom');
    },
  };

  expect(() => jar.fromJSON(data)).toThrow(TypeError);
  expect(jar.getAllCookies().map((c) => c.name)).toEqual(['old']);
});

test('fromJSON refuses a cookies array whose length cannot be read', () => {
  const jar = new CookieJar();
  jar.setCookie({ name: 'old', value: '1', domain: 'example.com', path: '/' });
  const cookies = new Proxy([], {
    get(target, key, receiver) {
      if (key === 'length') {
        throw new RangeError('boom');
      }

      return Reflect.get(target, key, receiver) as unknown;
    },
  });

  expect(() => jar.fromJSON({ cookies })).toThrow(TypeError);
  expect(jar.getAllCookies().map((c) => c.name)).toEqual(['old']);
});

describe('jar limits', () => {
  test('the jar-wide count stays true through every way a cookie is added or removed', () => {
    const jar = new CookieJar({ publicSuffixes: { remove: ['uk', 'co.uk'] } });
    const internals = jar as unknown as {
      cookieCount: number;
      buckets: Map<string, Map<string, unknown>>;
    };
    const expectTrueCount = (expected?: number): void => {
      let total = 0;
      for (const bucket of internals.buckets.values()) {
        total += bucket.size;
      }
      expect(internals.cookieCount).toBe(total);
      if (expected !== undefined) {
        expect(total).toBe(expected);
      }
    };
    const store = (name: string, domain: string, maxAge?: number): boolean =>
      jar.setCookie({
        name,
        value: '1',
        domain,
        path: '/',
        ...(maxAge === undefined ? {} : { maxAge, createdAt: Date.now() }),
      });
    const start = Date.now();

    // A new cookie, and one replaced.
    store('a', 'one.test');
    store('a', 'one.test');
    expectTrueCount(1);

    // One stored already expired deletes its twin.
    store('a', 'one.test', 0);
    expectTrueCount(0);

    // An expired `Set-Cookie` line.
    jar.processResponseHeaders(
      { 'set-cookie': ['b=1; Path=/'] },
      'https://two.test/',
    );
    jar.processResponseHeaders(
      { 'set-cookie': ['b=1; Path=/; Max-Age=0'] },
      'https://two.test/',
    );
    expectTrueCount(0);

    // Purged by clearExpiredCookies, and by a request reading them.
    store('c', 'three.test', 1);
    store('d', 'four.test', 1);
    setSystemTime(new Date(start + 5000));
    jar.clearExpiredCookies();
    expectTrueCount(0);
    store('c', 'three.test', 1);
    setSystemTime(new Date(start + 10_000));
    jar.getCookieHeaderString('https://three.test/');
    expectTrueCount(0);

    // Each scope of clear().
    store('e', 'five.test');
    store('e', 'six.five.test');
    jar.clear('five.test', 'hostname');
    expectTrueCount(1);
    jar.clear('five.test', 'domain');
    expectTrueCount(0);
    store('f', 'a.github.io');
    store('f', 'b.github.io');
    jar.clear('github.io', 'domain');
    expectTrueCount(0);
    store('g', 'example.co.uk');
    store('g', 'example.uk');
    store('g', 'example.org.uk');
    jar.clear('co.uk', 'domain');
    expectTrueCount(1);
    jar.clear();
    expectTrueCount(0);

    // Evicted by the site limit, an expired one among them.
    store('h', 'seven.test', 1);
    setSystemTime(new Date(start + 15_000));
    for (let index = 0; index <= 180; index++) {
      store(`n${index}`, 'seven.test');
    }
    expectTrueCount(150);

    // A restore starts over, and the jar-wide limit evicts by this count.
    const saved = jar.toJSON();
    jar.fromJSON(saved);
    expectTrueCount(150);

    // 150 + 3151 crosses 3300 and, the rest unused for 30 days, trims to 3000.
    for (let index = 0; index < 3150; index++) {
      store('i', `s${index}.test`);
    }
    setSystemTime(new Date(Date.now() + DAYS_31));
    store('i', 'last.test');
    expectTrueCount(3000);
  });

  const fill = (
    jar: CookieJar,
    count: number,
    options: { prefix?: string; domain?: string; isSecure?: boolean } = {},
  ): void => {
    const { prefix = 'c', domain = 'example.com', isSecure = false } = options;

    for (let index = 0; index < count; index++) {
      jar.setCookie({
        name: `${prefix}${index}`,
        value: 'v',
        domain,
        path: '/',
        secure: isSecure,
      });
    }
  };
  const names = (jar: CookieJar): string[] =>
    jar.getAllCookies().map((cookie) => cookie.name);
  const passDays = (days: number): void => {
    setSystemTime(new Date(Date.now() + days * DAY_MS));
  };

  test('a site past 180 cookies is evicted to 150, least recently stored first', () => {
    const jar = new CookieJar();
    fill(jar, 181);

    const kept = names(jar);
    expect(kept).toHaveLength(150);
    expect(kept).not.toContain('c30');
    expect(kept).toContain('c31');
    expect(kept).toContain('c180');
  });

  test('a site holding exactly 180 is left alone, and replacing one adds nothing', () => {
    const jar = new CookieJar();
    fill(jar, 180);
    fill(jar, 1);

    expect(names(jar)).toHaveLength(180);
  });

  test('a cookie read for a request is kept over ones not read since', () => {
    const jar = new CookieJar();
    fill(jar, 1);
    fill(jar, 1, { prefix: 'scoped', domain: 'a.example.com' });
    fill(jar, 178, { prefix: 'later', domain: 'b.example.com' });

    expect(jar.getCookieHeaderString('https://example.com/')).toBe('c0=v');
    fill(jar, 1, { prefix: 'last', domain: 'b.example.com' });

    const kept = names(jar);
    expect(kept).toContain('c0');
    expect(kept).not.toContain('scoped0');
  });

  test('subdomains count toward their site, and other sites are untouched', () => {
    const jar = new CookieJar();
    fill(jar, 5, { prefix: 'other', domain: 'other.test' });
    fill(jar, 100, { prefix: 'a', domain: 'a.example.com' });
    fill(jar, 81, { prefix: 'b', domain: 'b.example.com' });

    const kept = names(jar);
    expect(kept.filter((name) => name.startsWith('other'))).toHaveLength(5);
    expect(kept).toHaveLength(155);
  });

  test('a Secure cookie being stored evicts non-Secure ones first', () => {
    const jar = new CookieJar();
    fill(jar, 100, { prefix: 'old-secure', isSecure: true });
    fill(jar, 80, { prefix: 'plain' });
    fill(jar, 1, { prefix: 'new-secure', isSecure: true });

    const kept = names(jar);
    expect(kept).toHaveLength(150);
    expect(kept.filter((name) => name.startsWith('old-secure'))).toHaveLength(
      100,
    );
    expect(kept.filter((name) => name.startsWith('plain'))).toHaveLength(49);
  });

  test('with too few non-Secure cookies, a Secure store evicts the oldest Secure ones', () => {
    const jar = new CookieJar();
    fill(jar, 170, { prefix: 'secure', isSecure: true });
    fill(jar, 10, { prefix: 'plain' });
    fill(jar, 1, { prefix: 'new', isSecure: true });

    const kept = names(jar);
    expect(kept).toHaveLength(150);
    expect(kept.some((name) => name.startsWith('plain'))).toBe(false);
    expect(kept).not.toContain('secure20');
    expect(kept).toContain('secure21');
    expect(kept).toContain('new0');
  });

  test('a flood of non-Secure cookies over http pushes Secure ones no lower than 150', () => {
    const jar = new CookieJar();
    fill(jar, 170, { prefix: 'secure', isSecure: true });

    for (let index = 0; index < 500; index++) {
      jar.parseSetCookieHeader(
        `flood${index}=v; Domain=example.com; Path=/`,
        'http://evil.example.com/',
      );
    }

    const kept = names(jar);
    expect(kept.filter((name) => name.startsWith('secure'))).toHaveLength(150);
    expect(kept).not.toContain('secure19');
    expect(kept).toContain('secure20');
    expect(kept).not.toContain('flood475');
    expect(kept).toContain('flood476');
    expect(kept).toContain('flood499');
  });

  test('a non-Secure cookie stored beside 180 Secure ones is evicted, and the next one fits', () => {
    const jar = new CookieJar();
    fill(jar, 180, { prefix: 'secure', isSecure: true });

    const store = (name: string): boolean =>
      jar.setCookie({ name, value: 'v', domain: 'example.com', path: '/' });

    expect(store('first')).toBe(false);
    expect(names(jar)).toHaveLength(150);
    expect(store('second')).toBe(true);
    expect(names(jar)).toContain('second');
  });

  test('a jar full of Secure cookies does not lock out a site it has not seen', () => {
    const jar = new CookieJar();

    for (let site = 0; site < 33; site++) {
      fill(jar, 100, {
        prefix: 'secure',
        domain: `secure${site}.test`,
        isSecure: true,
      });
    }

    passDays(31);

    const store = (name: string): boolean =>
      jar.setCookie({ name, value: 'v', domain: 'bank.test', path: '/' });

    expect(store('first')).toBe(true);
    expect(store('session')).toBe(true);
    expect(jar.getCookieHeaderString('https://bank.test/')).toBe(
      'first=v; session=v',
    );
    expect(names(jar)).toHaveLength(3001);
  });

  test('a restore past the jar-wide limit evicts the least recently used, whatever their creation order', () => {
    // Listed by creation, as `toJSON` lists them, with the latest created the least
    // recently used, all unused for 40 days: the restore's own eviction takes the stalest.
    const now = Date.now();
    setSystemTime(new Date(now));
    const count = 3400;
    const restored = new CookieJar();
    restored.fromJSON({
      cookies: Array.from({ length: count }, (_, index) => ({
        name: `c${index}`,
        value: 'v',
        domain: `site${index}.test`,
        path: '/',
        createdAt: now - 50 * DAY_MS + index,
        lastAccessedAt: now - 40 * DAY_MS - index * 1000,
      })),
    });

    const kept = new Set(names(restored));
    const evicted = Array.from({ length: count }, (_, index) => index).filter(
      (index) => !kept.has(`c${index}`),
    );

    expect(evicted.length).toBeGreaterThan(0);
    // Every cookie evicted was used less recently than every cookie kept.
    expect(Math.min(...evicted)).toBe(count - evicted.length);
  });

  test('a restored jar evicts in the order the saved one would', () => {
    const jar = new CookieJar();
    fill(jar, 1, { prefix: 'read', domain: 'a.example.com' });
    fill(jar, 1, { prefix: 'unread', domain: 'b.example.com' });
    fill(jar, 178, { prefix: 'filler', domain: 'c.example.com' });
    // Read a millisecond on: a restore keeps recency by `lastAccessedAt`, and cookies
    // that share one in the order it lists them, which is creation order.
    setSystemTime(new Date(Date.now() + 1));
    expect(jar.getCookieHeaderString('https://a.example.com/')).toBe('read0=v');

    const restored = new CookieJar();
    restored.fromJSON(jar.toJSON());
    fill(restored, 1, { prefix: 'new' });

    const kept = names(restored);
    expect(kept).not.toContain('unread0');
    expect(kept).toContain('read0');
  });

  test('a jar of Secure cookies alone is held to the jar limit by a Secure store', () => {
    const jar = new CookieJar();

    for (let site = 0; site < 33; site++) {
      fill(jar, 100, {
        domain: `site${site}.test`,
        isSecure: true,
      });
    }

    passDays(31);
    fill(jar, 1, { prefix: 'new', domain: 'last.test', isSecure: true });

    expect(names(jar)).toHaveLength(3000);
    expect(names(jar)).toContain('new0');
  });

  test('replacing a cookie counts as using it', () => {
    const jar = new CookieJar();
    fill(jar, 180);
    fill(jar, 1);
    fill(jar, 1, { prefix: 'new' });

    const kept = names(jar);
    expect(kept).toContain('c0');
    expect(kept).not.toContain('c1');
  });

  test('a cookie whose path does not match a read does not count as used', () => {
    const jar = new CookieJar();
    jar.setCookie({
      name: 'deep',
      value: 'v',
      domain: 'example.com',
      path: '/deep',
    });
    fill(jar, 179, { prefix: 'filler', domain: 'a.example.com' });

    jar.getCookieHeaderString('https://example.com/');
    fill(jar, 1, { prefix: 'new' });

    expect(names(jar)).not.toContain('deep');
  });

  test('getCookieFor marks only the cookie it returns as used', () => {
    const jar = new CookieJar();

    for (const path of ['/', '/x']) {
      jar.setCookie({
        name: 'a',
        value: 'v',
        domain: 'example.com',
        path,
      });
    }

    fill(jar, 178, { prefix: 'filler' });
    expect(jar.getCookieFor('a', 'https://example.com/x/y')?.path).toBe('/x');
    fill(jar, 1, { prefix: 'new' });

    const paths = jar
      .getAllCookies()
      .filter((cookie) => cookie.name === 'a')
      .map((cookie) => cookie.path);
    expect(paths).toEqual(['/x']);
  });

  test('a Secure cookie withheld from an http read does not count as used', () => {
    const jar = new CookieJar();
    fill(jar, 1, { prefix: 'withheld', isSecure: true });
    fill(jar, 179, { prefix: 'filler', isSecure: true });

    expect(jar.getCookieHeaderString('http://example.com/')).toBe('');
    fill(jar, 1, { prefix: 'new', isSecure: true });

    expect(names(jar)).not.toContain('withheld0');
  });

  test('expired cookies go before any live one is evicted', () => {
    const jar = new CookieJar();
    const start = Date.now();
    setSystemTime(new Date(start));

    for (let index = 0; index < 40; index++) {
      jar.setCookie({
        name: `short${index}`,
        value: 'v',
        domain: 'example.com',
        path: '/',
        maxAge: 1,
      });
    }

    fill(jar, 140);
    setSystemTime(new Date(start + 2000));
    fill(jar, 1, { prefix: 'new' });

    const kept = names(jar);
    expect(kept).toHaveLength(141);
    expect(kept.some((name) => name.startsWith('short'))).toBe(false);
    expect(kept).toContain('c0');
  });

  test('the jar past 3300 cookies is evicted to 3000 across sites', () => {
    const jar = new CookieJar();

    for (let site = 0; site < 33; site++) {
      fill(jar, 100, { domain: `site${site}.test` });
    }

    expect(names(jar)).toHaveLength(3300);
    passDays(31);
    fill(jar, 1, { prefix: 'new', domain: 'last.test' });

    const domains = jar.getStoredDomains();
    expect(domains.reduce((sum, { count }) => sum + count, 0)).toBe(3000);
    expect(domains.map(({ domain }) => domain)).not.toContain('site0.test');
    expect(domains).toContainEqual({ domain: 'last.test', count: 1 });
  });

  test('the jar-wide limit evicts no cookie used in the last 30 days, as Chromium does', () => {
    const jar = new CookieJar();
    fill(jar, 1, { prefix: 'session', domain: 'bank.test' });

    for (let site = 0; site < 33; site++) {
      fill(jar, 100, { domain: `site${site}.test` });
    }

    // All used inside 30 days: the jar holds every one.
    expect(names(jar)).toHaveLength(3301);

    // 29 days on, the session is used; a day later the flood's cookies pass 30 days unused.
    passDays(29);
    expect(jar.getCookieHeaderString('https://bank.test/')).toBe('session0=v');
    passDays(2);

    for (let site = 0; site < 3; site++) {
      fill(jar, 100, { prefix: 'flood', domain: `flood${site}.test` });
    }

    // The first flood cookie trims the jar to 3000; the other 299 fit under 3300.
    const kept = names(jar);
    expect(kept).toHaveLength(3299);
    expect(kept).toContain('session0');
    expect(kept.filter((name) => name.startsWith('flood'))).toHaveLength(300);
  });

  test('past 3300 cookies all used inside 30 days, a store does not scan the jar', () => {
    const jar = new CookieJar();
    const internals = jar as unknown as {
      evict: (sites: string[], ...rest: unknown[]) => void;
    };
    const evict = internals.evict.bind(jar);
    let jarWidePasses = 0;
    internals.evict = (sites, ...rest) => {
      if (sites.length > 1) {
        jarWidePasses++;
      }
      evict(sites, ...rest);
    };

    for (let site = 0; site < 34; site++) {
      fill(jar, 100, { domain: `site${site}.test` });
    }

    expect(names(jar)).toHaveLength(3400);
    expect(jarWidePasses).toBe(0);

    passDays(31);
    fill(jar, 1, { prefix: 'new', domain: 'last.test' });

    expect(jarWidePasses).toBe(1);
    expect(names(jar)).toHaveLength(3000);
  });

  test.each(['getCookieHeaderString', 'getCookieFor'] as const)(
    'a cookie read by %s after the clock stepped back counts as unused from that earlier time',
    (read) => {
      const jar = new CookieJar();

      for (let site = 0; site < 33; site++) {
        fill(jar, 100, { domain: `site${site}.test` });
      }

      // Read 40 days in the past, then 31 days pass: unused for 31 days by its own time.
      passDays(-40);
      if (read === 'getCookieHeaderString') {
        jar.getCookieHeaderString('https://site0.test/');
      } else {
        expect(jar.getCookieFor('c0', 'https://site0.test/')).toBeDefined();
      }
      passDays(31);
      fill(jar, 1, { prefix: 'new', domain: 'last.test' });

      // Only what was read then has gone 30 days unused, so only that is evicted.
      const site0 = jar
        .getStoredDomains()
        .find(({ domain }) => domain === 'site0.test');
      expect(site0?.count).toBe(
        read === 'getCookieHeaderString' ? undefined : 99,
      );
      expect(names(jar)).toHaveLength(
        read === 'getCookieHeaderString' ? 3201 : 3300,
      );
    },
  );

  test('the jar-wide limit evicts only as many unused cookies as it has', () => {
    const jar = new CookieJar();

    for (let site = 0; site < 10; site++) {
      fill(jar, 10, { prefix: 'old', domain: `old${site}.test` });
    }

    passDays(31);

    for (let site = 0; site < 33; site++) {
      fill(jar, 100, { domain: `site${site}.test` });
    }

    // 100 unused cookies go as the jar passes 3300, and the 3300 recent ones stay.
    const kept = names(jar);
    expect(kept).toHaveLength(3300);
    expect(kept.some((name) => name.startsWith('old'))).toBe(false);
  });

  test('toJSON saves when each cookie was last used, and a restore keeps it', () => {
    const jar = new CookieJar();
    const start = Date.now();
    setSystemTime(new Date(start));
    fill(jar, 1, { prefix: 'old', domain: 'old.test' });
    passDays(31);
    fill(jar, 1, { prefix: 'recent', domain: 'recent.test' });

    const saved = jar.toJSON();
    expect(saved.cookies.map((cookie) => cookie.lastAccessedAt)).toEqual([
      start,
      start + 31 * DAY_MS,
    ]);
    expect(jar.getAllCookies()[0]).not.toHaveProperty('lastAccessedAt');

    const restored = new CookieJar();
    restored.fromJSON(saved);

    for (let site = 0; site < 33; site++) {
      fill(restored, 100, { domain: `site${site}.test` });
    }

    const kept = names(restored);
    expect(kept).not.toContain('old0');
    expect(kept).toContain('recent0');
  });

  test("a replaced cookie's place in the Cookie header survives toJSON and fromJSON", () => {
    const start = Date.now();
    const url = 'https://example.com/';
    const jar = new CookieJar();
    setSystemTime(new Date(start));
    jar.processResponseHeaders({ 'set-cookie': 'a=1' }, url);
    setSystemTime(new Date(start + 1000));
    jar.processResponseHeaders({ 'set-cookie': 'b=1' }, url);
    setSystemTime(new Date(start + 2000));
    jar.processResponseHeaders({ 'set-cookie': 'a=2' }, url);
    expect(jar.getCookieHeaderString(url)).toBe('a=2; b=1');

    const saved = jar.toJSON();
    const restored = new CookieJar();
    restored.fromJSON(saved);

    expect(restored.getCookieHeaderString(url)).toBe('a=2; b=1');
    // Saved only where it differs from `createdAt`, and left out of every read.
    expect(
      Object.fromEntries(
        saved.cookies.map((cookie) => [cookie.name, cookie.firstCreatedAt]),
      ),
    ).toEqual({ a: start, b: undefined });
    expect(restored.getAllCookies()[0]).not.toHaveProperty('firstCreatedAt');
  });

  test('a firstCreatedAt that is not a finite number is refused, and one later than now is read as now', () => {
    const jar = new CookieJar();
    const createdAt = Date.now() - 1000;
    setSystemTime(new Date(createdAt + 1000));
    for (const firstCreatedAt of ['1', Number.NaN, Infinity]) {
      expect(
        jar.setCookie({
          name: 'x',
          value: '1',
          domain: 'example.com',
          createdAt,
          firstCreatedAt: firstCreatedAt as number,
        }),
      ).toBe(false);
    }
    jar.setCookie({
      name: 'a',
      value: '1',
      domain: 'example.com',
      createdAt,
      firstCreatedAt: createdAt + 60_000,
    });
    jar.setCookie({
      name: 'b',
      value: '1',
      domain: 'example.com',
      createdAt: createdAt + 1000,
    });
    // Placed at now, not a minute ahead: tied with `b`'s creation, so before it, as
    // stored first. Read as given, it would come after `b`.
    expect(jar.getCookieHeaderString('https://example.com/')).toBe('a=1; b=1');
    expect(
      jar
        .toJSON()
        .cookies.map((cookie) => [cookie.name, cookie.firstCreatedAt]),
    ).toEqual([
      ['a', createdAt + 1000],
      ['b', undefined],
    ]);
  });

  test('a creation time later than its createdAt survives toJSON and fromJSON', () => {
    // A clock stepped back between `Set-Cookie`s: `b`, stored after `a`, is created after
    // it, though its `createdAt` is earlier, and the replacement keeps `a`'s place.
    const start = Date.now() - 10_000;
    const url = 'https://example.com/';
    const jar = new CookieJar();
    setSystemTime(new Date(start + 1000));
    jar.processResponseHeaders({ 'set-cookie': 'a=1' }, url);
    setSystemTime(new Date(start + 700));
    jar.processResponseHeaders({ 'set-cookie': 'b=1' }, url);
    setSystemTime(new Date(start + 500));
    jar.processResponseHeaders({ 'set-cookie': 'a=2' }, url);
    expect(jar.getCookieHeaderString(url)).toBe('a=2; b=1');

    const restored = new CookieJar();
    restored.fromJSON(jar.toJSON());

    expect(restored.getCookieHeaderString(url)).toBe('a=2; b=1');
  });

  test('same-name cookies that tie on creation time and path keep their order through a restore', () => {
    // Host-only and domain `sid` share a `createdAt` and a path, so the header sends them
    // in the order stored. Storing the host-only one again makes it the more recent, so a
    // payload listed by recency would restore the domain one first.
    const url = 'https://example.com/';
    const createdAt = Date.now();
    setSystemTime(new Date(createdAt));
    const jar = new CookieJar();
    jar.setCookie({
      name: 'sid',
      value: 'host',
      domain: 'example.com',
      hostOnly: true,
      path: '/',
      createdAt,
    });
    jar.setCookie({
      name: 'sid',
      value: 'domain',
      domain: 'example.com',
      path: '/',
      createdAt,
    });
    setSystemTime(new Date(createdAt + 1000));
    jar.setCookie({
      name: 'sid',
      value: 'host',
      domain: 'example.com',
      hostOnly: true,
      path: '/',
      createdAt,
    });
    expect(jar.getCookieFor('sid', url)?.value).toBe('host');

    const restored = new CookieJar();
    restored.fromJSON(jar.toJSON());

    expect(restored.getCookieFor('sid', url)?.value).toBe('host');
  });

  test('a far-future firstCreatedAt is read as now, and a restore starts the creation clock over', () => {
    // Neither a caller's value nor a discarded jar's can pin later cookies' creation ahead.
    const url = 'https://example.com/';
    const now = Date.now();
    setSystemTime(new Date(now));
    const jar = new CookieJar();
    jar.setCookie({
      name: 'x',
      value: '1',
      domain: 'example.com',
      path: '/',
      firstCreatedAt: 8e15,
    });
    jar.processResponseHeaders({ 'set-cookie': ['p=1', 'q=1', 'r=1'] }, url);

    // Stored at the same instant, none ahead of now: no `firstCreatedAt` to save.
    expect(
      jar
        .toJSON()
        .cookies.map((cookie) => [cookie.name, cookie.firstCreatedAt]),
    ).toEqual([
      ['x', undefined],
      ['p', undefined],
      ['q', undefined],
      ['r', undefined],
    ]);

    // A jar that held a creation time a day ahead - its clock stepped back since - is
    // emptied by a restore, which leaves nothing of it to come after.
    setSystemTime(new Date(now + DAY_MS));
    jar.processResponseHeaders({ 'set-cookie': 'late=1' }, url);
    setSystemTime(new Date(now));
    jar.fromJSON({ cookies: [] });
    jar.processResponseHeaders({ 'set-cookie': 'A=1' }, url);
    jar.setCookie({
      name: 'B',
      value: '1',
      domain: 'example.com',
      path: '/',
      createdAt: now,
    });
    jar.parseSetCookieHeader('C=1', url);

    expect(jar.getCookieHeaderString(url)).toBe('A=1; B=1; C=1');
    expect(
      jar
        .toJSON()
        .cookies.every((cookie) => cookie.firstCreatedAt === undefined),
    ).toBe(true);
  });

  test('cookies stored in one millisecond keep their header order through toJSON and fromJSON', () => {
    // Same-path cookies one response sets share a millisecond, and the header orders them
    // by creation. A later read touches some of them, so recency would order them
    // differently: the payload lists them by creation, which keeps the header as it was -
    // and which of two same-name cookies a server reads first.
    const now = Date.now();
    setSystemTime(new Date(now));
    const jar = new CookieJar();
    jar.processResponseHeaders(
      {
        'set-cookie': [
          'a=1; Path=/',
          'f=6; Path=/',
          'i=9; Path=/; Secure',
          'dup=dom; Path=/; Domain=example.com',
          'dup=host; Path=/; Secure',
        ],
      },
      'https://example.com/',
    );
    // A later plain-http read touches only the cookies that are not `Secure`.
    setSystemTime(new Date(now + 1000));
    jar.getCookieHeaderString('http://example.com/');

    // Saved before the https read below, which would touch them all again.
    const saved = jar.toJSON();
    const header = 'a=1; f=6; i=9; dup=dom; dup=host';
    expect(jar.getCookieHeaderString('https://example.com/')).toBe(header);

    const restored = new CookieJar();
    restored.fromJSON(saved);

    expect(restored.getCookieHeaderString('https://example.com/')).toBe(header);
    // Ordered without a fractional time: every saved time is a whole millisecond.
    expect(
      saved.cookies.every(
        (cookie) =>
          cookie.firstCreatedAt === undefined ||
          Number.isInteger(cookie.firstCreatedAt),
      ),
    ).toBe(true);

    // An emptied jar starts over: a cookie stored at the same instant again takes its own
    // time, with no creation time left to come after.
    jar.clear();
    setSystemTime(new Date(now));
    jar.processResponseHeaders({ 'set-cookie': 'z=1' }, 'https://example.com/');
    expect(jar.toJSON().cookies[0]).not.toHaveProperty('firstCreatedAt');
  });

  test('eviction orders cookies by lastAccessedAt, then by when they were stored; toJSON lists them by creation', () => {
    const now = Date.now();
    setSystemTime(new Date(now));
    const cookie = (name: string, lastAccessedAt?: number) => ({
      name,
      value: 'v',
      domain: 'example.com',
      path: '/',
      createdAt: now,
      ...(lastAccessedAt === undefined ? {} : { lastAccessedAt }),
    });

    const jar = new CookieJar();
    jar.fromJSON({
      cookies: [
        cookie('usedNow', now),
        cookie('stale', now - 89 * DAY_MS),
        ...Array.from({ length: 178 }, (_, index) =>
          cookie(`filler${index}`, now - 1000),
        ),
      ],
    });

    expect(
      jar
        .toJSON()
        .cookies.map(({ name }) => name)
        .slice(0, 2),
    ).toEqual(['usedNow', 'stale']);

    fill(jar, 1, { prefix: 'new' });

    const kept = names(jar);
    expect(kept).toContain('usedNow');
    expect(kept).not.toContain('stale');
    expect(kept).not.toContain('filler29');
    expect(kept).toContain('filler30');
  });

  test('a restored cookie with no lastAccessedAt counts as used at the restore', () => {
    const restored = new CookieJar();
    restored.fromJSON({
      cookies: [
        {
          name: 'saved',
          value: 'v',
          domain: 'saved.test',
          path: '/',
          createdAt: Date.now() - 60 * DAY_MS,
        },
        {
          name: 'nulled',
          value: 'v',
          domain: 'saved.test',
          path: '/',
          createdAt: Date.now(),
          lastAccessedAt: null as unknown as number,
        },
      ],
    });

    for (let site = 0; site < 33; site++) {
      fill(restored, 100, { domain: `site${site}.test` });
    }

    expect(names(restored)).toContain('saved');
    expect(names(restored)).toContain('nulled');
  });

  test('setCookie refuses a lastAccessedAt that is not a finite time, and reads a later one as now', () => {
    const jar = new CookieJar();
    const cookie = { name: 'a', value: 'v', domain: 'a.test', path: '/' };

    for (const bad of [Number.NaN, Infinity, -Infinity, '1', {}]) {
      expect(
        jar.setCookie({ ...cookie, lastAccessedAt: bad as unknown as number }),
      ).toBe(false);
    }

    expect(names(jar)).toHaveLength(0);

    const now = Date.now();
    setSystemTime(new Date(now));
    expect(
      jar.setCookie({ ...cookie, lastAccessedAt: now + 365 * DAY_MS }),
    ).toBe(true);
    expect(jar.toJSON().cookies[0]?.lastAccessedAt).toBe(now);
  });

  test('fromJSON holds a payload to the limits and reports the short count', () => {
    const jar = new CookieJar();
    const cookies = Array.from({ length: 200 }, (_, index) => ({
      name: `c${index}`,
      value: 'v',
      domain: 'example.com',
      path: '/',
      createdAt: Date.now(),
    }));

    // Trimmed once, over the whole site: 200 down to 150.
    expect(jar.fromJSON({ cookies })).toBe(150);
    expect(names(jar)).toContain('c199');
    expect(names(jar)).not.toContain('c49');
    expect(names(jar)).toContain('c50');
  });

  test("fromJSON applies a crowded site's eviction order to all its cookies, not those filed so far", () => {
    // As a 0.1.0 jar, which had no limit, saves 181 older Secure cookies and one newer
    // ordinary one: the ordinary one goes first, then the stalest Secure ones.
    const now = Date.now();
    const secure = Array.from({ length: 181 }, (_, index) => ({
      name: `s${index}`,
      value: 'v',
      domain: 'example.com',
      path: '/',
      secure: true,
      createdAt: now - 10 * DAY_MS,
      lastAccessedAt: now - 10 * DAY_MS + index,
    }));
    const ordinary = {
      name: 'plain',
      value: 'v',
      domain: 'example.com',
      path: '/',
      createdAt: now - DAY_MS,
      lastAccessedAt: now - DAY_MS,
    };
    const jar = new CookieJar();

    expect(jar.fromJSON({ cookies: [...secure, ordinary] })).toBe(150);
    const kept = names(jar);
    expect(kept).not.toContain('plain');
    expect(kept).not.toContain('s30');
    expect(kept).toContain('s31');
  });

  test("fromJSON trims a crowded site before the jar's own limit can take others' cookies", () => {
    // 3121 Secure cookies, each on a site of its own, and 181 newer non-Secure ones on
    // one site, all unused for over 30 days: the crowded site's own trim to 150 leaves
    // 3271, under the jar's limit, so no Secure cookie goes.
    const now = Date.now();
    const secure = Array.from({ length: 3121 }, (_, index) => ({
      name: 's',
      value: 'v',
      domain: `site${index}.test`,
      path: '/',
      secure: true,
      createdAt: now - 90 * DAY_MS,
      lastAccessedAt: now - 60 * DAY_MS,
    }));
    const crowded = Array.from({ length: 181 }, (_, index) => ({
      name: `c${index}`,
      value: 'v',
      domain: 'crowded.test',
      path: '/',
      createdAt: now - 90 * DAY_MS,
      lastAccessedAt: now - 40 * DAY_MS + index,
    }));
    const jar = new CookieJar();

    expect(jar.fromJSON({ cookies: [...secure, ...crowded] })).toBe(3271);
    expect(
      jar.getAllCookies().filter((cookie) => cookie.secure === true),
    ).toHaveLength(3121);
    expect(
      jar.getAllCookies().filter((cookie) => cookie.domain === 'crowded.test'),
    ).toHaveLength(150);
  });

  test('reading a URL removes expired cookies of its sites, whatever their names', () => {
    const jar = new CookieJar();
    const start = Date.now();
    setSystemTime(new Date(start));

    for (const domain of ['example.com', 'other.test']) {
      jar.setCookie({
        name: 'short',
        value: 'v',
        domain,
        path: '/admin',
        maxAge: 1,
      });
    }

    setSystemTime(new Date(start + 2000));

    expect(jar.getCookieFor('unrelated', 'https://example.com/')).toBe(
      undefined,
    );
    expect(jar.getStoredDomains()).toEqual([
      { domain: 'other.test', count: 1 },
    ]);
  });
});

describe('Leave Secure Cookies Alone reaches the sites on either side of a domain', () => {
  interface ShadowInternals {
    // A stored cookie always has its domain.
    buckets: Map<
      string,
      Map<string, { cookie: Cookie & { domain: string }; expiresAt: number }>
    >;
    bucketKeysUnder: Map<string, Set<string>>;
    wouldShadowSecureCookie: (
      name: string,
      wireName: string | undefined,
      domain: string,
      path: string,
    ) => boolean;
  }

  const internalsOf = (jar: CookieJar): ShadowInternals =>
    jar as unknown as ShadowInternals;

  const isIPText = (host: string): boolean =>
    host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host);

  // An IPv6 address is one host with its brackets or without them.
  const unbracketed = (host: string): string =>
    host.startsWith('[') ? host.slice(1, -1) : host;

  // Domain-match for the lowercase ASCII hosts these tests use: the same host, or, for
  // two names, one ending in a dot and the other.
  const domainMatchesByText = (host: string, domain: string): boolean =>
    unbracketed(host) === unbracketed(domain) ||
    (!isIPText(host) && !isIPText(domain) && host.endsWith(`.${domain}`));

  const pathMatchesByText = (path: string, cookiePath: string): boolean =>
    cookiePath === '/' ||
    path === cookiePath ||
    (path.startsWith(cookiePath) &&
      (cookiePath.endsWith('/') || path.charAt(cookiePath.length) === '/'));

  /**
   * The rule read off every stored cookie, whatever bucket holds it: a live Secure cookie
   * of the name whose domain matches `domain` in either direction and whose path `path`
   * path-matches. Returns the key of the bucket holding the first one, or `null`.
   */
  const shadowingSite = (
    jar: CookieJar,
    name: string,
    domain: string,
    path: string,
  ): string | null => {
    const now = Date.now();

    for (const [site, bucket] of internalsOf(jar).buckets) {
      for (const { cookie, expiresAt } of bucket.values()) {
        if (
          cookie.secure === true &&
          cookie.name === name &&
          now < expiresAt &&
          (domainMatchesByText(domain, cookie.domain) ||
            domainMatchesByText(cookie.domain, domain)) &&
          pathMatchesByText(path, cookie.path ?? '/')
        ) {
          return site;
        }
      }
    }

    return null;
  };

  /** `bucketKeysUnder` as sorted entries, and the same built from the bucket keys. */
  const indexEntries = (
    jar: CookieJar,
  ): {
    held: Array<[string, string[]]>;
    rebuilt: Array<[string, string[]]>;
  } => {
    const internals = internalsOf(jar);
    const byName = (a: [string, string[]], b: [string, string[]]): number =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    const rebuilt = new Map<string, string[]>();

    // Each name a key ends in after a dot, but for the empty one after a trailing dot,
    // which names nothing.
    for (const site of internals.buckets.keys()) {
      for (
        let dot = site.indexOf('.');
        dot !== -1 && dot !== site.length - 1;
        dot = site.indexOf('.', dot + 1)
      ) {
        const parent = site.slice(dot + 1);
        rebuilt.set(parent, [...(rebuilt.get(parent) ?? []), site]);
      }
    }

    return {
      held: Array.from(
        internals.bucketKeysUnder,
        ([parent, keys]): [string, string[]] => [parent, [...keys].sort()],
      ).sort(byName),
      rebuilt: Array.from(rebuilt, ([parent, keys]): [string, string[]] => [
        parent,
        keys.sort(),
      ]).sort(byName),
    };
  };

  test.each([
    {
      direction:
        'a host-only plant on a domain over a Secure cookie of a site behind a nested suffix',
      secureURL: 'https://bucket.s3.amazonaws.com/',
      secureHeader: 'session=real; Secure',
      plantURL: 'http://amazonaws.com/',
      plantHeader: 'session=evil',
      secureSite: 'bucket.s3.amazonaws.com',
      plantSite: 'amazonaws.com',
    },
    {
      direction:
        'a Domain= plant on a domain over a Secure cookie of a site behind a nested suffix',
      secureURL: 'https://bucket.s3.amazonaws.com/',
      secureHeader: 'session=real; Secure',
      plantURL: 'http://www.amazonaws.com/',
      plantHeader: 'session=evil; Domain=amazonaws.com',
      secureSite: 'bucket.s3.amazonaws.com',
      plantSite: 'amazonaws.com',
    },
    {
      direction:
        'a plant on a site behind a nested suffix under a Secure cookie of the domain above',
      secureURL: 'https://www.amazonaws.com/',
      secureHeader: 'session=real; Secure; Domain=amazonaws.com',
      plantURL: 'http://bucket.s3.amazonaws.com/',
      plantHeader: 'session=evil',
      secureSite: 'amazonaws.com',
      plantSite: 'bucket.s3.amazonaws.com',
    },
    {
      direction:
        'a plant on a host under a site behind a nested suffix, two sites below the Secure cookie',
      secureURL: 'https://amazonaws.com/',
      secureHeader: 'session=real; Secure',
      plantURL: 'http://deep.bucket.s3.amazonaws.com/',
      plantHeader: 'session=evil',
      secureSite: 'amazonaws.com',
      plantSite: 'bucket.s3.amazonaws.com',
    },
    {
      direction:
        'a plant on a public suffix over a Secure cookie of a site under it',
      secureURL: 'https://user.github.io/',
      secureHeader: 'session=real; Secure',
      plantURL: 'http://github.io/',
      plantHeader: 'session=evil',
      secureSite: 'user.github.io',
      plantSite: 'github.io',
    },
    {
      direction: 'a plant on a site under a Secure cookie of its public suffix',
      secureURL: 'https://github.io/',
      secureHeader: 'session=real; Secure',
      plantURL: 'http://www.user.github.io/',
      plantHeader: 'session=evil; Domain=user.github.io',
      secureSite: 'github.io',
      plantSite: 'user.github.io',
    },
  ])(
    '$direction is refused',
    ({
      secureURL,
      secureHeader,
      plantURL,
      plantHeader,
      secureSite,
      plantSite,
    }) => {
      const jar = new CookieJar();
      jar.parseSetCookieHeader(secureHeader, secureURL);

      // The two cookies are filed apart: the refusal crosses from one bucket to another.
      expect(Array.from(internalsOf(jar).buckets.keys())).toEqual([secureSite]);
      expect(secureSite).not.toBe(plantSite);

      jar.parseSetCookieHeader(plantHeader, plantURL);

      expect(jar.getAllCookies().map((c) => c.value)).toEqual(['real']);

      // Stored once the Secure cookie is gone, in the other bucket.
      jar.clear(secureSite, 'domain');
      jar.parseSetCookieHeader(plantHeader, plantURL);

      expect(jar.getAllCookies().map((c) => c.value)).toEqual(['evil']);
      expect(Array.from(internalsOf(jar).buckets.keys())).toEqual([plantSite]);
    },
  );

  test.each([
    {
      why: 'a sibling site behind the same nested suffix',
      plantURL: 'http://other.s3.amazonaws.com/',
      plantHeader: 'session=other',
    },
    {
      why: 'a site behind another nested suffix of the same domain',
      plantURL: 'http://t.compute-1.amazonaws.com/',
      plantHeader: 'session=other',
    },
    {
      why: 'a name that only ends in the same letters',
      plantURL: 'http://xbucket.s3.amazonaws.com/',
      plantHeader: 'session=other',
    },
    {
      why: 'another name on the domain above',
      plantURL: 'http://amazonaws.com/',
      plantHeader: 'other=other',
    },
    {
      why: 'a path the Secure cookie is not sent under',
      plantURL: 'http://amazonaws.com/',
      plantHeader: 'scoped=other; Path=/public',
    },
  ])('a plant is stored beside a Secure cookie for $why', (plant) => {
    const jar = new CookieJar();
    jar.parseSetCookieHeader(
      'session=real; Secure',
      'https://bucket.s3.amazonaws.com/',
    );
    jar.parseSetCookieHeader(
      'scoped=real; Secure; Path=/admin',
      'https://bucket.s3.amazonaws.com/admin',
    );

    jar.parseSetCookieHeader(plant.plantHeader, plant.plantURL);

    expect(
      jar
        .getAllCookies()
        .map((c) => c.value)
        .sort(),
    ).toEqual(['other', 'real', 'real']);
  });

  test('a site under a domain is found for as long as its bucket lasts, and no longer', () => {
    const jar = new CookieJar();
    const start = Date.now();
    setSystemTime(new Date(start));
    const plant = (): number => {
      jar.parseSetCookieHeader('session=evil', 'http://amazonaws.com/');
      const stored = jar.getCookiesFor('http://amazonaws.com/').length;
      jar.clear('amazonaws.com', 'hostname');
      return stored;
    };
    const expectIndexTrue = (): void => {
      const { held, rebuilt } = indexEntries(jar);
      expect(held).toEqual(rebuilt);
    };

    jar.parseSetCookieHeader(
      'session=one; Secure; Max-Age=10',
      'https://a.s3.amazonaws.com/',
    );
    jar.parseSetCookieHeader(
      'session=two; Secure',
      'https://b.s3.amazonaws.com/',
    );
    expectIndexTrue();
    expect(plant()).toBe(0);

    // One of the two sites is removed whole: the other still refuses the plant.
    jar.clear('b.s3.amazonaws.com', 'domain');
    expectIndexTrue();
    expect(plant()).toBe(0);

    // The last one expires where it is stored, its bucket still held: no refusal.
    setSystemTime(new Date(start + 11_000));
    expect(internalsOf(jar).buckets.has('a.s3.amazonaws.com')).toBe(true);
    expect(plant()).toBe(1);

    expect(jar.clearExpiredCookies()).toBe(1);
    expectIndexTrue();
    expect(internalsOf(jar).bucketKeysUnder.size).toBe(0);

    // Restored from JSON, the sites under the domain are found again.
    jar.parseSetCookieHeader(
      'session=three; Secure',
      'https://c.s3.amazonaws.com/',
    );
    const restored = new CookieJar();
    restored.fromJSON(JSON.parse(JSON.stringify(jar.toJSON())));
    restored.parseSetCookieHeader('session=evil', 'http://amazonaws.com/');
    expect(restored.getAllCookies().map((c) => c.value)).toEqual(['three']);
    expect(indexEntries(restored).held).toEqual([
      ['amazonaws.com', ['c.s3.amazonaws.com']],
      ['com', ['c.s3.amazonaws.com']],
      ['s3.amazonaws.com', ['c.s3.amazonaws.com']],
    ]);

    // Emptied, the jar holds no name to look under.
    restored.clear();
    expect(internalsOf(restored).bucketKeysUnder.size).toBe(0);
    restored.parseSetCookieHeader('session=evil', 'http://amazonaws.com/');
    expect(restored.getAllCookies().map((c) => c.value)).toEqual(['evil']);
  });

  const HOSTS = [
    'com',
    'amazonaws.com',
    'www.amazonaws.com',
    's3.amazonaws.com',
    'a.s3.amazonaws.com',
    'b.s3.amazonaws.com',
    'x.a.s3.amazonaws.com',
    't.compute-1.amazonaws.com',
    'io',
    'github.io',
    'u1.github.io',
    'u2.github.io',
    'www.u1.github.io',
    'example.com',
    'app.example.com',
    'deep.app.example.com',
    'example.com.',
    'app.example.com.',
    'uk',
    'co.uk',
    'shop.co.uk',
    'www.shop.co.uk',
    'localhost',
    'app.localhost',
    'intranet',
    '127.0.0.1',
    '10.0.0.5',
    '[::1]',
  ];
  const NAMES = ['session', 'id', '__Secure-token'];
  const PATHS = ['/', '/a', '/a/b', '/a/'];
  const REQUEST_PATHS = ['/', '/a/x', '/a/b/c', '/b'];

  test.each([
    { label: 'the default list', seed: 0x5eed01, publicSuffixes: undefined },
    {
      label: 'a nested suffix removed',
      seed: 0x5eed02,
      publicSuffixes: { remove: ['s3.amazonaws.com', 'github.io'] },
    },
    {
      label: 'suffixes removed down to the top',
      seed: 0x5eed03,
      publicSuffixes: { remove: ['uk', 'co.uk', 'com'] },
    },
    {
      label: 'suffixes added',
      seed: 0x5eed04,
      publicSuffixes: { add: ['app.example.com', 'www.amazonaws.com'] },
    },
  ])(
    'over a seeded run of stores, removals, expiries and restores the answer is the one every stored cookie gives: $label',
    ({ seed, publicSuffixes }) => {
      // mulberry32: the same sequence on every run.
      let state: number = seed;
      const random = (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(list: readonly T[]): T =>
        list[Math.floor(random() * list.length)];
      const chance = (probability: number): boolean => random() < probability;
      // A host, or a name above it: what a `Domain=` may name, and what it may not.
      const nameAtOrAbove = (host: string): string => {
        const labels = host.split('.');
        return labels.slice(Math.floor(random() * labels.length)).join('.');
      };

      let now = Date.UTC(2026, 0, 1);
      setSystemTime(new Date(now));

      let jar = new CookieJar({ publicSuffixes });
      const answers = (): {
        allowed: number;
        refusedBySelfOrParent: number;
        refusedBySiteUnder: number;
      } => ({ allowed: 0, refusedBySelfOrParent: 0, refusedBySiteUnder: 0 });
      const tally = {
        fromSetCookie: answers(),
        askedDirectly: answers(),
        restores: 0,
        leftAsItWas: 0,
      };

      let step = 0;
      let isStoring = false;

      // Every answer is compared: those a `Set-Cookie` asks for, with the arguments it
      // asks with, and those asked for directly after each step.
      const watch = (watched: CookieJar): void => {
        const internals = internalsOf(watched);
        const check = internals.wouldShadowSecureCookie.bind(watched);

        internals.wouldShadowSecureCookie = (name, wireName, domain, path) => {
          const isRefused = check(name, wireName, domain, path);
          const site = shadowingSite(watched, name, domain, path);

          if (isRefused !== (site !== null)) {
            throw new Error(
              `step ${step}: the check for ${JSON.stringify([name, domain, path])} answered ${String(isRefused)}, the stored cookies say ${String(site !== null)}`,
            );
          }

          const counted = isStoring ? tally.fromSetCookie : tally.askedDirectly;

          if (site === null) {
            counted.allowed++;
          } else if (site.endsWith(`.${domain}`)) {
            counted.refusedBySiteUnder++;
          } else {
            counted.refusedBySelfOrParent++;
          }

          return isRefused;
        };
      };

      watch(jar);

      for (; step < 1500; step++) {
        const roll = random();
        const host = pick(HOSTS);

        if (roll < 0.5) {
          const isSecureScheme = chance(0.45);
          const name = pick(NAMES);
          const domainAttribute = chance(0.4) ? nameAtOrAbove(host) : null;
          const pathAttribute = chance(0.5) ? pick(PATHS) : null;
          const requestPath = pick(REQUEST_PATHS);
          const isSecureCookie = chance(isSecureScheme ? 0.7 : 0.1);
          const header = [
            `${name}=v${step}`,
            ...(isSecureCookie ? ['Secure'] : []),
            ...(domainAttribute === null ? [] : [`Domain=${domainAttribute}`]),
            ...(pathAttribute === null ? [] : [`Path=${pathAttribute}`]),
            ...(chance(0.3) ? [`Max-Age=${pick([0, 3, 20, 100])}`] : []),
          ].join('; ');
          const url = `${isSecureScheme ? 'https' : 'http'}://${host}${requestPath}`;
          const isLoopback =
            host === 'localhost' ||
            host.endsWith('.localhost') ||
            host === '127.0.0.1' ||
            host === '[::1]';
          // Through the public API alone: an insecure cookie over plain `http:` that a
          // stored Secure cookie covers leaves the jar as it was.
          const lastSlash = requestPath.lastIndexOf('/');
          const isCovered =
            !isSecureScheme &&
            !isSecureCookie &&
            !isLoopback &&
            shadowingSite(
              jar,
              name,
              domainAttribute ?? host,
              pathAttribute ??
                (lastSlash === 0 ? '/' : requestPath.slice(0, lastSlash)),
            ) !== null;
          const before = JSON.stringify(jar.toJSON());

          isStoring = true;
          jar.parseSetCookieHeader(header, url);
          isStoring = false;

          if (isCovered) {
            tally.leftAsItWas++;
            expect(JSON.stringify(jar.toJSON())).toBe(before);
          }
        } else if (roll < 0.62) {
          jar.setCookie({
            name: pick(NAMES),
            value: `p${step}`,
            domain: chance(0.3) ? nameAtOrAbove(host) : host,
            path: pick(PATHS),
            secure: chance(0.6),
            hostOnly: chance(0.5),
            ...(chance(0.3) ? { maxAge: pick([0, 3, 20, 100]) } : {}),
          });
        } else if (roll < 0.7) {
          jar.clear(host, chance(0.5) ? 'hostname' : 'domain');
        } else if (roll < 0.8) {
          now += Math.floor(random() * 15_000);
          setSystemTime(new Date(now));
        } else if (roll < 0.85) {
          jar.clearExpiredCookies();
        } else if (roll < 0.91) {
          // Removes the expired cookies of the sites it scans, leaving their buckets.
          jar.getCookiesFor(`https://${host}${pick(REQUEST_PATHS)}`);
        } else if (roll < 0.92) {
          jar.clear();
        } else if (roll < 0.96) {
          jar.fromJSON(JSON.parse(JSON.stringify(jar.toJSON())));
          tally.restores++;
        } else {
          const restored = new CookieJar({ publicSuffixes });
          restored.fromJSON(JSON.parse(JSON.stringify(jar.toJSON())));
          watch(restored);
          jar = restored;
          tally.restores++;
        }

        const { held, rebuilt } = indexEntries(jar);
        expect(held).toEqual(rebuilt);

        // The whole grid every tenth step: each step's `Set-Cookie` checks are compared
        // as they are made, and the grid run after every step costs seconds.
        if (step % 10 !== 0) {
          continue;
        }

        const internals = internalsOf(jar);

        for (const name of NAMES) {
          for (const domain of HOSTS) {
            for (const path of PATHS) {
              internals.wouldShadowSecureCookie(name, name, domain, path);
            }
          }
        }
      }

      // The run reached each kind of answer, a site under the domain included.
      expect(tally.fromSetCookie.allowed).toBeGreaterThan(100);
      expect(tally.fromSetCookie.refusedBySelfOrParent).toBeGreaterThan(10);
      expect(tally.fromSetCookie.refusedBySiteUnder).toBeGreaterThan(3);
      expect(tally.askedDirectly.allowed).toBeGreaterThan(10_000);
      expect(tally.askedDirectly.refusedBySelfOrParent).toBeGreaterThan(2000);
      expect(tally.askedDirectly.refusedBySiteUnder).toBeGreaterThan(500);
      expect(tally.restores).toBeGreaterThan(50);
      expect(tally.leftAsItWas).toBeGreaterThan(20);
    },
    60_000,
  );

  test('an insecure Set-Cookie into a jar of 100,000 sites is checked without a scan of them', () => {
    const jar = new CookieJar();

    for (let site = 0; site < 100_000; site++) {
      jar.setCookie({
        name: 'session',
        value: 'real',
        domain: `site${site}.test`,
        secure: true,
      });
    }

    const { buckets } = internalsOf(jar);
    expect(buckets.size).toBe(100_000);

    // Every way of walking the jar's sites, counted on the map itself: by lookup, the
    // 2000 checks walk none of them; a scan would walk all 100,000 for each.
    let walks = 0;
    let lookups = 0;
    const counted = buckets as unknown as Record<PropertyKey, unknown>;
    for (const method of [
      'keys',
      'values',
      'entries',
      'forEach',
      Symbol.iterator,
    ] as const) {
      const original = Reflect.get(Map.prototype, method) as (
        ...args: unknown[]
      ) => unknown;
      counted[method] = function (this: unknown, ...args: unknown[]): unknown {
        walks++;
        return Reflect.apply(original, this, args);
      };
    }
    const get = Reflect.get(Map.prototype, 'get') as (key: unknown) => unknown;
    counted.get = function (this: unknown, key: unknown): unknown {
      lookups++;
      return Reflect.apply(get, this, [key]);
    };

    try {
      for (let plant = 0; plant < 1000; plant++) {
        jar.parseSetCookieHeader('session=plain', `http://plant${plant}.test/`);
        jar.parseSetCookieHeader(
          'session=evil',
          `http://www.site${plant}.test/`,
        );
      }
    } finally {
      for (const method of [
        'keys',
        'values',
        'entries',
        'forEach',
        Symbol.iterator,
        'get',
      ] as const) {
        Reflect.deleteProperty(counted, method);
      }
    }

    expect(walks).toBe(0);
    // A few lookups a check - its own site, and those above and under its domain - not
    // one for each of the 100,000 sites.
    expect(lookups).toBeLessThan(2000 * 20);

    // Each plant beside the sites is stored, and each over a site's Secure cookie refused.
    expect(buckets.size).toBe(101_000);
    expect(
      jar.getAllCookies().filter((cookie) => cookie.value === 'evil'),
    ).toEqual([]);
  }, 60_000);
});

test('a domain is mapped to ASCII once for a Set-Cookie and not again for the next naming it', () => {
  const jar = new CookieJar();
  const mapped = spyOn(tr46Module, 'toASCII');
  try {
    jar.parseSetCookieHeader(
      'a=1; Domain=example.co.uk; Path=/',
      'https://www.example.co.uk/',
    );
    const first = mapped.mock.calls.length;
    jar.parseSetCookieHeader(
      'b=1; Domain=example.co.uk; Path=/',
      'https://www.example.co.uk/',
    );

    // The cookie's domain and the request host, once each.
    expect(first).toBe(2);
    expect(mapped.mock.calls.length).toBe(first);
  } finally {
    mapped.mockRestore();
  }

  // Past the names it keeps, each is still normalized as it would be.
  for (let index = 0; index < 100; index++) {
    jar.parseSetCookieHeader(
      `c${String(index)}=1; Domain=Site${String(index)}.example`,
      `https://www.site${String(index)}.example/`,
    );
  }
  expect(jar.getCookiesFor('https://www.example.co.uk/')).toHaveLength(2);
  expect(jar.getCookiesFor('https://x.site99.example/')).toHaveLength(1);
  expect(jar.getStoredDomains()).toContainEqual({
    domain: 'site7.example',
    count: 1,
  });
});

test('a domain used often stays mapped while many others pass through', () => {
  const jar = new CookieJar();
  const mapped = spyOn(tr46Module, 'toASCII');
  try {
    jar.setCookie({ name: 'a', value: '1', domain: 'often.example' });
    for (let index = 0; index < 200; index++) {
      jar.setCookie({
        name: 'b',
        value: '1',
        domain: `site${String(index)}.example`,
      });
      jar.setCookie({ name: 'a', value: '1', domain: 'often.example' });
    }
    const oftenMappings = mapped.mock.calls.filter(
      ([name]) => name === 'often.example',
    );

    expect(oftenMappings).toHaveLength(1);
    expect(
      (Reflect.get(jar, 'normalizedDomains') as Map<string, string>).size,
    ).toBe(64);
  } finally {
    mapped.mockRestore();
  }
});

test('a name longer than any domain is normalized but not kept', () => {
  const jar = new CookieJar();
  const kept = (): number =>
    (Reflect.get(jar, 'normalizedDomains') as Map<string, string>).size;

  expect(
    jar.setCookie({ name: 'a', value: '1', domain: 'x'.repeat(100_000) }),
  ).toBe(false);
  expect(kept()).toBe(0);
  expect(jar.setCookie({ name: 'a', value: '1', domain: 'example.com' })).toBe(
    true,
  );
  expect(kept()).toBe(1);
});

describe('a subclass that overrides a public method', () => {
  test('a method set to undefined on the jar is no override that reads as the class method', () => {
    const cases: [
      'getAllCookies' | 'getCookiesFor' | 'setCookie',
      (jar: CookieJar) => unknown,
    ][] = [
      ['getAllCookies', (jar) => jar.toJSON()],
      [
        'getCookiesFor',
        (jar) => jar.getCookieHeaderString('https://example.com/'),
      ],
      ['getCookiesFor', (jar) => jar.getCookieFor('a', 'https://example.com/')],
      [
        'setCookie',
        (jar) =>
          jar.processResponseHeaders(
            { 'set-cookie': 'b=2' },
            'https://example.com/',
          ),
      ],
    ];
    for (const [name, use] of cases) {
      const jar = new CookieJar();
      jar.setCookie({ name: 'a', value: '1', domain: 'example.com' });
      Object.defineProperty(jar, name, { value: undefined });

      expect(() => use(jar)).toThrow(TypeError);
    }
  });

  test('its getAllCookies decides which cookies toJSON saves, with their metadata', () => {
    class PersistentOnlyJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        return super
          .getAllCookies()
          .filter((c) => c.maxAge !== undefined || c.expires !== undefined);
      }
    }

    const jar = new PersistentOnlyJar();
    jar.setCookie({ name: 'session', value: 's', domain: 'example.com' });
    jar.setCookie({
      name: 'kept',
      value: 'k',
      domain: 'example.com',
      maxAge: 3600,
    });
    // A host-only cookie of the same name, domain and path is another cookie, which the
    // override leaves out too.
    jar.setCookie({
      name: 'kept',
      value: 'h',
      domain: 'example.com',
      hostOnly: true,
    });

    const saved = jar.toJSON().cookies;
    expect(saved.map((c) => [c.name, c.value])).toEqual([['kept', 'k']]);
    expect(typeof saved[0]?.lastAccessedAt).toBe('number');
  });

  test('a cookie its getAllCookies lists changed is not saved, so a redacted value is not written', () => {
    class RedactingJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        return super
          .getAllCookies()
          .map((c) =>
            c.name === 'token'
              ? { ...c, value: 'REDACTED' }
              : c.name === 'later'
                ? { ...c, expires: new Date(Date.now() + 1000) }
                : { ...c },
          );
      }
    }

    const jar = new RedactingJar();
    jar.setCookie({ name: 'token', value: 'secret', domain: 'example.com' });
    jar.setCookie({
      name: 'later',
      value: 'l',
      domain: 'example.com',
      expires: new Date(Date.now() + 60_000),
    });
    jar.setCookie({
      name: 'kept',
      value: 'k',
      domain: 'example.com',
      expires: new Date(Date.now() + 60_000),
    });

    const json = JSON.stringify(jar);
    expect(json).not.toContain('secret');
    expect(jar.toJSON().cookies.map((c) => [c.name, c.value])).toEqual([
      ['kept', 'k'],
    ]);
  });

  test('an expiry from another realm matches the stored one', () => {
    class ProjectingJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        return super.getAllCookies().map((c) =>
          c.expires === undefined
            ? c
            : {
                ...c,
                expires: vm.runInNewContext(
                  `new Date(${c.expires.getTime()})`,
                ) as Date,
              },
        );
      }
    }

    const jar = new ProjectingJar();
    const expires = new Date(Date.now() + 60_000);
    jar.setCookie({ name: 'kept', value: 'k', domain: 'example.com', expires });

    expect(jar.toJSON().cookies.map((c) => [c.name, c.value])).toEqual([
      ['kept', 'k'],
    ]);
  });

  const unreadable = (): never => {
    throw new Error('unreadable');
  };
  const withUnreadableIndex = (list: Cookie[]): Cookie[] => {
    Object.defineProperty(list, 0, {
      enumerable: true,
      configurable: true,
      get: unreadable,
    });
    return list;
  };

  test.each<[string, (cookies: Cookie[]) => Cookie[]]>([
    [
      'a field',
      (cookies) => [
        ...cookies,
        Object.defineProperty({ ...cookies[0] }, 'value', {
          enumerable: true,
          get: unreadable,
        }),
      ],
    ],
    [
      'a name',
      (cookies) => [
        ...cookies,
        Object.defineProperty({ ...cookies[0] }, 'name', { get: unreadable }),
      ],
    ],
    [
      'a host-only flag',
      (cookies) => [
        ...cookies,
        Object.defineProperty({ ...cookies[0] }, 'hostOnly', {
          get: unreadable,
        }),
      ],
    ],
    [
      'a field list',
      (cookies) => [
        ...cookies,
        new Proxy({ ...cookies[0] }, { ownKeys: unreadable }),
      ],
    ],
    ['an array entry', (cookies) => withUnreadableIndex([...cookies])],
    [
      'an entry of an array from another realm',
      (cookies) =>
        withUnreadableIndex(
          Object.assign(vm.runInNewContext('[]') as Cookie[], cookies),
        ),
    ],
  ])('a listing with %s that cannot be read fails the save', (_, list) => {
    class UnreadableJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        return list(super.getAllCookies());
      }
    }

    const jar = new UnreadableJar();
    jar.setCookie({ name: 'a', value: 'secret', domain: 'example.com' });
    jar.setCookie({ name: 'b', value: 'b', domain: 'example.com' });

    expect(() => jar.toJSON()).toThrow('unreadable');
  });

  test('a cookie listed with a field hidden from JSON is not saved, so the hidden value is not written', () => {
    class HidingJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        return super.getAllCookies().map((c) => {
          if (c.name !== 'token') {
            return c;
          }
          // As many fields as stored, `value` among them, but not enumerable.
          const copy: Record<string, unknown> = { ...c, displayValue: '***' };
          Object.defineProperty(copy, 'value', { enumerable: false });
          return copy as unknown as Cookie;
        });
      }
    }

    const jar = new HidingJar();
    jar.setCookie({ name: 'token', value: 'secret', domain: 'example.com' });
    jar.setCookie({ name: 'kept', value: 'k', domain: 'example.com' });

    expect(JSON.stringify(jar)).not.toContain('secret');
    expect(jar.toJSON().cookies.map((c) => c.name)).toEqual(['kept']);
  });

  test('a cookie listed again with its name made non-enumerable is left out', () => {
    class RelistingJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        const cookies = super.getAllCookies();
        const copy = cookies.find((c) => c.name === 'copied') as Cookie;
        return [
          ...cookies,
          Object.defineProperty({ ...copy }, 'name', {
            value: copy.name,
            enumerable: false,
          }),
        ];
      }
    }

    const jar = new RelistingJar();
    jar.setCookie({ name: 'copied', value: 'secret', domain: 'example.com' });
    jar.setCookie({ name: 'kept', value: 'k', domain: 'example.com' });

    expect(JSON.stringify(jar)).not.toContain('secret');
    expect(jar.toJSON().cookies.map((c) => c.name)).toEqual(['kept']);
  });

  test('a host-only flag a listed cookie inherits does not name the cookie it is', () => {
    class InheritingJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        // Its own fields unchanged, over a prototype that says host-only.
        return super
          .getAllCookies()
          .map((c) =>
            Object.assign(Object.create({ hostOnly: true }) as Cookie, c),
          );
      }
    }

    const jar = new InheritingJar();
    jar.setCookie({
      name: 'sid',
      value: 'host',
      domain: 'example.com',
      hostOnly: true,
    });
    jar.setCookie({ name: 'sid', value: 'shared', domain: 'example.com' });

    expect(jar.toJSON().cookies.map((c) => c.value)).toEqual([
      'host',
      'shared',
    ]);
  });

  test.each<[string, (cookie: Record<string, unknown>) => void]>([
    [
      'hides a later field',
      (cookie) => {
        Object.defineProperty(cookie, 'value', { enumerable: false });
      },
    ],
    [
      'removes a later field the prototype has a getter for',
      (cookie) => {
        Reflect.deleteProperty(cookie, 'secure');
      },
    ],
  ])(
    'a listed cookie whose name getter %s is left out, read as its fields are then',
    (_, change) => {
      class ChangingJar extends CookieJar {
        public override getAllCookies(): Cookie[] {
          return super.getAllCookies().map((c) => {
            if (c.name !== 'token') {
              return c;
            }
            const prototype = {
              get secure(): never {
                throw new Error('inherited secure read');
              },
            };
            const copy = Object.create(
              prototype,
              Object.getOwnPropertyDescriptors(c),
            ) as Record<string, unknown>;
            Object.defineProperty(copy, 'name', {
              enumerable: true,
              get(): string {
                change(copy);
                return 'token';
              },
            });
            return copy as unknown as Cookie;
          });
        }
      }

      const jar = new ChangingJar();
      jar.setCookie({
        name: 'token',
        value: 'secret',
        domain: 'example.com',
        secure: true,
      });
      jar.setCookie({ name: 'kept', value: 'k', domain: 'example.com' });

      expect(JSON.stringify(jar)).not.toContain('secret');
      expect(jar.toJSON().cookies.map((c) => c.name)).toEqual(['kept']);
    },
  );

  test('an expiry is read as it is listed, so a Date the listing reuses for the next cookie changes nothing', () => {
    class ReusingJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        const cookies = super.getAllCookies();
        const shared = new Date(0);
        // Each listed with the one `Date`, set to its expiry as it is yielded.
        cookies[Symbol.iterator] = function* (): ArrayIterator<Cookie> {
          for (const cookie of Array.prototype.values.call(cookies)) {
            shared.setTime(cookie.expires?.getTime() ?? 0);
            yield { ...cookie, expires: shared };
          }
        };
        return cookies;
      }
    }

    const jar = new ReusingJar();
    const soon = Date.now() + 60_000;
    jar.setCookie({
      name: 'a',
      value: 'a',
      domain: 'example.com',
      expires: new Date(soon),
    });
    jar.setCookie({
      name: 'b',
      value: 'b',
      domain: 'example.com',
      expires: new Date(soon + 60_000),
    });

    expect(jar.toJSON().cookies.map((c) => c.name)).toEqual(['a', 'b']);
  });

  test.each([
    ['changed after it is read', 60_000, true],
    ['changed before it is read and restored after', -1, false],
  ] as const)(
    'an expiry is kept as it was read: one %s',
    (_, shift, isSaved) => {
      class ShiftingJar extends CookieJar {
        public override getAllCookies(): Cookie[] {
          return super.getAllCookies().map((c) => {
            const expires = c.expires as Date;
            const time = expires.getTime();
            const { value, ...rest } = c;
            if (shift < 0) {
              expires.setTime(time + 60_000);
            }
            // `value` read after `expires`, moving or restoring the one `Date`.
            return {
              ...rest,
              get value(): string {
                expires.setTime(shift < 0 ? time : time + shift);
                return value;
              },
            };
          });
        }
      }

      const jar = new ShiftingJar();
      jar.setCookie({
        name: 'a',
        value: 'a',
        domain: 'example.com',
        expires: new Date(Date.now() + 60_000),
      });

      expect(jar.toJSON().cookies.length).toBe(isSaved ? 1 : 0);
    },
  );

  test('only an expiry is read as a time', () => {
    class PassThroughJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        return super.getAllCookies();
      }
    }

    const jar = new PassThroughJar();
    jar.setCookie({ name: 'a', value: 'a', domain: 'example.com' });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its receiver, and restored below
    const originalGetTime = Date.prototype.getTime;
    let timeReads = 0;
    // Counts the reads, restored below.
    Date.prototype.getTime = function (this: Date): number {
      timeReads++;
      return Reflect.apply(originalGetTime, this, []);
    };
    try {
      expect(jar.toJSON().cookies.length).toBe(1);
    } finally {
      Date.prototype.getTime = originalGetTime;
    }

    expect(timeReads).toBe(0);
  });

  test('each listed cookie is read once', () => {
    let nameReads = 0;
    class ReadOnceJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        const once = super.getAllCookies()[0];
        // The stored name on its first read, a throw on any other.
        return [
          {
            ...once,
            get name(): string {
              if (nameReads++ > 0) {
                throw new Error('read twice');
              }
              return 'once';
            },
          },
        ];
      }
    }

    const jar = new ReadOnceJar();
    jar.setCookie({ name: 'once', value: 'o', domain: 'example.com' });

    expect(jar.toJSON().cookies.map((c) => c.name)).toEqual(['once']);
    expect(nameReads).toBe(1);
  });

  test('an array listed with an iterator of its own is read through that iterator', () => {
    class IteratingJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        const cookies = super.getAllCookies();
        // Every cookie at its index, but only the persistent ones iterated: the iterator
        // of an array prototype from another realm, also its `values`, as the standard
        // iterator is.
        const persistent = function* (): ArrayIterator<Cookie> {
          for (const cookie of Array.prototype.values.call(cookies)) {
            if (cookie.expires !== undefined) {
              yield cookie;
            }
          }
        };
        const prototype = vm.runInNewContext('[]') as Cookie[];
        prototype[Symbol.iterator] = persistent;
        prototype.values = persistent;
        Object.setPrototypeOf(cookies, prototype);
        return cookies;
      }
    }

    const jar = new IteratingJar();
    jar.setCookie({ name: 'session', value: 's', domain: 'example.com' });
    jar.setCookie({
      name: 'persistent',
      value: 'p',
      domain: 'example.com',
      expires: new Date(Date.now() + 60_000),
    });

    expect(jar.toJSON().cookies.map((c) => c.name)).toEqual(['persistent']);
  });

  test("an array's iterator is read once, and one that is not a function fails the save", () => {
    let iteratorReads = 0;
    class OnceIteratorJar extends CookieJar {
      public override getAllCookies(): Cookie[] {
        const cookies = super.getAllCookies();
        Object.defineProperty(cookies, Symbol.iterator, {
          get(): unknown {
            return iteratorReads++ === 0
              ? undefined
              : Array.prototype[Symbol.iterator];
          },
        });
        return cookies;
      }
    }

    const jar = new OnceIteratorJar();
    jar.setCookie({ name: 'session', value: 's', domain: 'example.com' });

    expect(() => jar.toJSON()).toThrow(TypeError);
    expect(iteratorReads).toBe(1);
  });

  test("its getCookiesFor decides the Cookie header and getCookieFor's answer", () => {
    class FilteringJar extends CookieJar {
      public override getCookiesFor(url: string): Cookie[] {
        return super.getCookiesFor(url).filter((c) => c.name !== 'secret');
      }
    }

    const jar = new FilteringJar();
    jar.setCookie({ name: 'secret', value: 's', domain: 'example.com' });
    jar.setCookie({ name: 'kept', value: 'k', domain: 'example.com' });

    expect(jar.getCookieHeaderString('https://example.com/')).toBe('kept=k');
    expect(jar.getCookieFor('secret', 'https://example.com/')).toBeUndefined();
    expect(jar.getCookieFor('kept', 'https://example.com/')?.value).toBe('k');
  });

  test('one set on the instance is asked too', () => {
    const jar = new CookieJar();
    jar.setCookie({ name: 'a', value: '1', domain: 'example.com' });
    jar.getCookiesFor = () => [];

    expect(jar.getCookieHeaderString('https://example.com/')).toBe('');
    expect(jar.getCookieFor('a', 'https://example.com/')).toBeUndefined();
  });

  test('one read through a getter is read once, so the one called is the one compared', () => {
    const jar = new CookieJar();
    jar.setCookie({ name: 'a', value: '1', domain: 'example.com' });
    // Each answers its override once, then takes itself away, so a second read would reach
    // the class's own method.
    const once = <Name extends 'getCookiesFor' | 'setCookie'>(
      name: Name,
      method: CookieJar[Name],
    ): void => {
      Object.defineProperty(jar, name, {
        configurable: true,
        get() {
          Reflect.deleteProperty(jar, name);
          return method;
        },
      });
    };

    once('getCookiesFor', () => []);
    expect(jar.getCookieHeaderString('https://example.com/')).toBe('');
    once('getCookiesFor', () => []);
    expect(jar.getCookieFor('a', 'https://example.com/')).toBeUndefined();

    once('setCookie', () => false);
    jar.processResponseHeaders(
      { 'set-cookie': ['tracker=t'] },
      'https://example.com/',
    );
    expect(jar.getAllCookies().map((c) => c.name)).toEqual(['a']);
  });

  test('one installed on CookieJar.prototype is asked too', () => {
    // Restored as they were, and called with a jar as `this`.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const { getCookiesFor, setCookie } = CookieJar.prototype;
    try {
      CookieJar.prototype.getCookiesFor = function (url: string): Cookie[] {
        return getCookiesFor.call(this, url).filter((c) => c.name !== 'theme');
      };
      CookieJar.prototype.setCookie = function (cookie): boolean {
        return cookie.name === 'tracker' ? false : setCookie.call(this, cookie);
      };

      const jar = new CookieJar();
      jar.processResponseHeaders(
        { 'set-cookie': ['tracker=t', 'theme=dark', 'session=s'] },
        'https://example.com/',
      );

      expect(jar.getCookieHeaderString('https://example.com/')).toBe(
        'session=s',
      );
      expect(jar.getCookieFor('theme', 'https://example.com/')).toBeUndefined();
      expect(jar.getAllCookies().map((c) => c.name)).toEqual([
        'theme',
        'session',
      ]);
    } finally {
      CookieJar.prototype.getCookiesFor = getCookiesFor;
      CookieJar.prototype.setCookie = setCookie;
    }
  });

  test('its setCookie decides what a response stores', () => {
    const offered: string[] = [];

    class RefusingJar extends CookieJar {
      public override setCookie(
        cookie: Parameters<CookieJar['setCookie']>[0],
      ): boolean {
        offered.push(cookie.name);
        return cookie.name === 'tracker' ? false : super.setCookie(cookie);
      }
    }

    const jar = new RefusingJar();
    jar.processResponseHeaders(
      {
        'set-cookie': [
          'tracker=t; Domain=example.com',
          'session=s; Domain=example.com',
        ],
      },
      'https://example.com/',
    );

    expect(offered).toEqual(['tracker', 'session']);
    expect(jar.getCookieHeaderString('https://example.com/')).toBe('session=s');
  });
});

describe('allowSecureOnLocal', () => {
  test('false keeps Secure cookies to https: and wss:, loopback hosts included', () => {
    const strict = new CookieJar({ allowSecureOnLocal: false });
    const local = new CookieJar();

    for (const jar of [strict, local]) {
      jar.processResponseHeaders(
        { 'set-cookie': ['sid=1; Secure'] },
        'http://localhost/',
      );
    }

    expect(strict.getCookieHeaderString('http://localhost/')).toBe('');
    expect(local.getCookieHeaderString('http://localhost/')).toBe('sid=1');

    // Stored by hand, it is still sent only over https:.
    strict.setCookie({
      name: 'sid',
      value: '2',
      domain: 'localhost',
      secure: true,
    });
    expect(strict.getCookieHeaderString('http://localhost/')).toBe('');
    expect(strict.getCookieHeaderString('https://localhost/')).toBe('sid=2');
  });

  test('null or omitted is the default; anything but a boolean throws', () => {
    const fromNull = new CookieJar({ allowSecureOnLocal: null });
    fromNull.processResponseHeaders(
      { 'set-cookie': ['sid=1; Secure'] },
      'http://localhost/',
    );
    expect(fromNull.getCookieHeaderString('http://localhost/')).toBe('sid=1');

    expect(
      () => new CookieJar({ allowSecureOnLocal: 'no' as unknown as boolean }),
    ).toThrow('CookieJar options allowSecureOnLocal must be a boolean');
  });
});
