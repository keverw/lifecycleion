import { getOrCompute } from '../internal/bounded-cache';
import {
  assertKnownFields,
  assertOptionsObject,
  fieldNames,
} from '../internal/known-fields';
import { MAX_COOKIE_LIFETIME_SECONDS } from './consts';
import { forEachOwnIndex, readCopiedIndex } from '../internal/array-indices';
import { toASCII } from 'tr46';
import {
  HOST_TO_ASCII_OPTIONS,
  canonicalizeBracketedIPv6Content,
  checkDNSLength,
  isHostTooLongToNormalize,
  parseURL,
  isIPv4,
  isIPv6,
  toAsciiDots,
} from '../domain-utils/helpers';
import { describeValue } from '../internal/describe-value';
import { PublicSuffixResolver } from './public-suffix';
import type { PublicSuffixOverrides } from './public-suffix';
import type { AdapterResponseHeaders } from './types';
import { assertHeaderRecord } from './internal/plain-record';
import {
  asciiLowercase,
  hasWhitespaceEdge,
  isBlankText,
  trimSpacesAndTabs,
} from '../internal/ascii-text';
import { isNullish } from '../internal/is-nullish';
import { isLoopbackHost } from './internal/loopback-host';
import { monthIndexOf, utcMoment } from './internal/calendar-date';
import {
  assertArrayLength,
  copyArrayValue,
  MAX_COPIED_ARRAY_LENGTH,
} from '../internal/array-copy';
import {
  isWritableCookieName,
  isWritableCookieValue,
} from './internal/cookie-text';

/** {@link MAX_COOKIE_LIFETIME_SECONDS} in milliseconds. */
const MAX_COOKIE_LIFETIME_MS = MAX_COOKIE_LIFETIME_SECONDS * 1000;

/** A cookie's expiry fields as the jar holds it to the lifetime cap. See {@link cookieLifetime}. */
interface CookieLifetime {
  createdAt: number;
  maxAge?: number;
  /** `expires` by its time. */
  expires?: number;
  /** When the cookie expires: `maxAge` first, then `expires`, else never (a session cookie). */
  expiresAt: number;
}

/**
 * A cookie's lifetime as the jar holds it: measured from `createdAt`, with `maxAge` and
 * `expires` held to {@link MAX_COOKIE_LIFETIME_SECONDS} from there. One within the cap,
 * or absent, is left as given.
 *
 * `setCookie` stores these fields and the `expiresAt` the jar judges expiry by, so a
 * cookie is sent exactly while it is not purged. Capped before any sum is taken: a
 * `maxAge` large enough to overflow `createdAt + maxAge * 1000` expires at the cap rather
 * than reading as unreadable. `null` when a field cannot take part - a `createdAt` or
 * `maxAge` that is not a finite number, an `expires` time that is `NaN` - so the jar
 * never holds a cookie whose expiry is `NaN` and therefore never past.
 *
 * The returned `createdAt` is never later than `now`: the cap (and `maxAge`) count from it, so a
 * persisted jar claiming a creation five years on would hold a cookie past the cap.
 */
function cookieLifetime(
  rawCreatedAt: unknown,
  maxAge: unknown,
  expires: number | undefined,
  now: number,
): CookieLifetime | null {
  if (typeof rawCreatedAt !== 'number' || !Number.isFinite(rawCreatedAt)) {
    return null;
  }

  const createdAt = Math.min(rawCreatedAt, now);

  if (
    maxAge !== undefined &&
    (typeof maxAge !== 'number' || !Number.isFinite(maxAge))
  ) {
    return null;
  }

  if (expires !== undefined && Number.isNaN(expires)) {
    return null;
  }

  const latest = createdAt + MAX_COOKIE_LIFETIME_MS;
  const lifetime: CookieLifetime = { createdAt, expiresAt: Infinity };

  if (expires !== undefined) {
    lifetime.expires = Math.min(expires, latest);
    lifetime.expiresAt = lifetime.expires;
  }

  if (maxAge !== undefined) {
    lifetime.maxAge = Math.min(maxAge, MAX_COOKIE_LIFETIME_SECONDS);
    lifetime.expiresAt = createdAt + lifetime.maxAge * 1000;
  }

  return lifetime;
}

/**
 * `cookie`'s expiry fields set to `lifetime`'s: those it carries, each the jar's own
 * value, so a stored cookie reads as the jar judges its expiry. A `maxAge` decides it, as
 * `Max-Age` wins over `Expires` (RFC 6265bis §5.7), so an `expires` beside one - which
 * would read as a lifetime the jar does not keep - is dropped.
 */
function applyLifetime(cookie: Cookie, lifetime: CookieLifetime): void {
  cookie.createdAt = lifetime.createdAt;

  if (lifetime.maxAge !== undefined) {
    cookie.maxAge = lifetime.maxAge;
    delete cookie.expires;
  } else if (lifetime.expires !== undefined) {
    cookie.expires = new Date(lifetime.expires);
  }
}

/**
 * A request host, or a stored cookie domain, prepared for matching against many of the
 * other: its IP literal read once, and its normalized form once, when first asked for.
 */
interface PreparedHost {
  host: string;
  canonicalIP: string | null;
  normalized?: string;
}

/** What a `Set-Cookie` with a `Domain` has settled about that domain before it is stored. */
interface KnownDomainScope {
  /** The domain's site: its bucket. */
  site: string;
  /** Whether a cookie for the domain is kept for that host alone (see `isHostOnlyDomain`). */
  isHostOnlyDomain: boolean;
}

interface ParsedCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: Date;
  maxAge?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface Cookie {
  name: string;
  value: string;
  /** The host the cookie belongs to; an IPv6 address without its brackets (`::1`). */
  domain?: string;
  /**
   * True when the cookie must not match subdomains: a Set-Cookie with no `Domain=`, a last
   * `Domain=` that is empty or `.` (even after a valid one: the last wins, as Chrome and
   * Firefox read it), or a `Domain=` naming a public suffix that is the request host
   * itself (`Domain=localhost` from `http://localhost/`), and for every cookie of an IP
   * address. Also true for a cookie given to `setCookie` or restored by `fromJSON` whose
   * domain is an IP address, or a public suffix under the jar's list, which is stored as
   * that last `Set-Cookie` stores it.
   */
  hostOnly?: boolean;
  path?: string;
  expires?: Date;
  /**
   * Seconds from {@link createdAt}; no synthetic `expires` when only Max-Age was sent (RFC 6265).
   * It decides the lifetime over an `expires`, which is not stored beside it.
   */
  maxAge?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  /** Epoch ms when the cookie was stored. Used with {@link maxAge} to compute expiry. */
  createdAt: number;
  /**
   * Epoch ms when the jar last stored, sent or read the cookie; a cookie used in the last 30
   * days is never evicted by the jar-wide limit (see {@link CookieJar}). Written by `toJSON`
   * so a restored jar keeps it; `setCookie` takes it as given, a time later than now as now,
   * and as now when absent. `getAllCookies` and the other reads leave it out.
   */
  lastAccessedAt?: number;
  /**
   * Epoch ms when a cookie of this name, domain and path was first stored, as the jar
   * keeps it: kept by a later one that replaced it (RFC 6265 §5.3 step 11.3), and, for a
   * cookie stored now - a `Set-Cookie`, or `setCookie` with no `createdAt` - no earlier
   * than any cookie stored since the jar was last emptied, so one stored after the clock
   * stepped back still comes after them. It orders the `Cookie` header. Written by
   * `toJSON` only where it differs from {@link createdAt}, so a restored jar orders its
   * header as this one did; `setCookie` takes it as given, a time later than `createdAt`
   * included, a time later than now as now, and as `createdAt` when absent.
   * `getAllCookies` and the other reads leave it out.
   */
  firstCreatedAt?: number;
}

/**
 * Input shape for {@link CookieJar.setCookie}. Identical to {@link Cookie} except
 * `createdAt` is optional — the jar injects `Date.now()` when omitted.
 */
export type CookieInput = Omit<Cookie, 'createdAt'> & { createdAt?: number };

export interface CookieJarJSON {
  cookies: Cookie[];
}

/**
 * A cookie as the jar holds it. `cookie` is the jar's own object, as `setCookie` vetted
 * it, and is never handed out: every read returns a copy (see {@link copyCookie}), so
 * nothing a caller does to a returned cookie reaches the jar.
 */
interface StoredCookie {
  cookie: Cookie;
  /** `cookie`'s domain prepared for matching, so a send does not read it again per cookie. */
  preparedDomain: PreparedHost;
  /** When the cookie's identity was first stored; orders the `Cookie` header. */
  creationTime: number;
  /**
   * The jar's creation clock when the identity was first stored: orders cookies that share
   * a `creationTime` - the ones a response sets in one millisecond - as stored.
   */
  creationOrder: number;
  /** The jar's access clock when the cookie was last stored or read; orders eviction. */
  lastAccess: number;
  /** Epoch ms when the cookie was last stored or read; see {@link SAFE_FROM_JAR_LIMIT_MS}. */
  lastAccessTime: number;
  /** When the cookie expires, from its capped lifetime; `Infinity` for a session cookie. */
  expiresAt: number;
}

/**
 * Orders stored cookies least recently used first, as Chromium orders them: by the time each
 * was last used, then, for cookies used at the same time, by the jar's access clock.
 */
function byLeastRecentlyUsed(a: StoredCookie, b: StoredCookie): number {
  return a.lastAccessTime - b.lastAccessTime || a.lastAccess - b.lastAccess;
}

/**
 * Orders stored cookies by creation, as the `Cookie` header orders cookies of one path
 * length: by creation time, then, for cookies created in the same millisecond, by the order
 * they were stored in.
 */
function byCreation(a: StoredCookie, b: StoredCookie): number {
  return a.creationTime - b.creationTime || a.creationOrder - b.creationOrder;
}

/** A copy of a stored cookie, its `expires` a `Date` of its own. */
function copyCookie(cookie: Cookie): Cookie {
  const copy = { ...cookie };

  if (cookie.expires !== undefined) {
    copy.expires = new Date(cookie.expires);
  }

  return copy;
}

/** A listed cookie's own enumerable fields, each read once (see `CookieJar.toJSON`). */
type ListedCookie = ReadonlyMap<string, unknown>;

/** The iterator every array is listed through unless it has one of its own. */
const ARRAY_ITERATOR: unknown = Array.prototype[Symbol.iterator];

/**
 * Whether `iterator`, read from the array `list`, is the iterator arrays have: this
 * realm's, or, for an array from another realm (a `vm` context), its own realm's - the
 * function its prototype, itself an array as every realm's `Array.prototype` is, holds
 * as both `[Symbol.iterator]` and `values`. A prototype that cannot be read is none.
 */
function isArrayIteratorOf(list: unknown, iterator: unknown): boolean {
  if (iterator === ARRAY_ITERATOR) {
    return true;
  }

  if (!Array.isArray(list)) {
    return false;
  }

  try {
    const proto: unknown = Reflect.getPrototypeOf(list);
    return (
      Array.isArray(proto) &&
      Reflect.getOwnPropertyDescriptor(proto, Symbol.iterator)?.value ===
        iterator &&
      Reflect.getOwnPropertyDescriptor(proto, 'values')?.value === iterator
    );
  } catch {
    return false;
  }
}

/**
 * Whether every listing of a stored cookie (see `CookieJar.toJSON`) is that cookie unchanged:
 * the same own enumerable fields - a field made non-enumerable is one taken out, as
 * `JSON.stringify` leaves it out - each the same value, a `Date` the same time read by
 * `Date.prototype.getTime`, so one from another realm (a `vm` context) is compared as one
 * of this realm's and an overridden `getTime` is not called. `undefined`, for a stored
 * cookie not listed, is not, and neither is a listing that holds a `null` copy, one with a
 * field that could not be read.
 */
function isListedAsStored(
  listings: readonly (ListedCookie | null)[] | undefined,
  entry: StoredCookie,
): boolean {
  if (listings === undefined) {
    return false;
  }

  const stored = entry.cookie as unknown as Record<string, unknown>;
  const storedKeys = Object.keys(stored);

  return listings.every(
    (listed) =>
      listed !== null &&
      listed.size === storedKeys.length &&
      storedKeys.every((key) => {
        if (!listed.has(key)) {
          return false;
        }

        const storedValue = stored[key];
        const listedValue = listed.get(key);

        if (!(storedValue instanceof Date)) {
          return Object.is(listedValue, storedValue);
        }

        try {
          return (
            Date.prototype.getTime.call(listedValue) === storedValue.getTime()
          );
        } catch {
          // No `Date`: not the stored expiry.
          return false;
        }
      }),
  );
}

/** RFC 6265 §5.2.2 delta-seconds: an optional `-`, then digits only. */
const MAX_AGE_PATTERN = /^-?\d+$/;

/**
 * The URL schemes cookies are stored from and sent to, as browsers keep them: HTTP and
 * the WebSocket schemes, which share HTTP's cookies. Any other (`ftp:`, `file:`, an app's
 * own) neither stores nor is sent a cookie.
 */
const COOKIE_SCHEMES: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'ws:',
  'wss:',
]);

/**
 * RFC 6265bis §5.6: a cookie whose name and value together pass this is ignored.
 * Compared with `String#length`, which counts octets here: a `Set-Cookie` line is read a
 * character per byte (latin1), and `setCookie` refuses a character above U+00FF.
 */
const MAX_COOKIE_NAME_VALUE_BYTES = 4096;

// The limits Chromium keeps (`CookieMonster`): past the maximum, cookies are evicted down
// to the target, so a burst of `Set-Cookie` lines is not an eviction per line.
const MAX_COOKIES_PER_SITE = 180;
const COOKIES_PER_SITE_AFTER_EVICTION = 150;
const MAX_COOKIES_IN_JAR = 3300;
const COOKIES_IN_JAR_AFTER_EVICTION = 3000;
// Chromium's `kSafeFromGlobalPurgeDays`: a cookie used this recently is never evicted by
// the jar-wide limit, which then lets the jar grow past it.
const SAFE_FROM_JAR_LIMIT_MS = 30 * 24 * 60 * 60 * 1000;

type CookieNamePrefix = '__host-http-' | '__host-' | '__http-' | '__secure-';

/**
 * The name a server reads a cookie by in the `Cookie` header: its own, or for a nameless
 * cookie, sent as its value alone, what comes before the value's first `=` - or the whole
 * value where it has none - trimmed as a name is.
 */
function cookieWireName(name: string, value: string): string {
  if (name !== '') {
    return name;
  }

  const eqIndex = value.indexOf('=');
  return trimSpacesAndTabs(eqIndex === -1 ? value : value.slice(0, eqIndex));
}

/**
 * The cookie name prefix `text` starts with, matched ASCII case-insensitively as
 * browsers match it, or `null` for none: RFC 6265bis §4.1.3's `__Secure-` and
 * `__Host-`, and the `__Http-` and `__Host-Http-` prefixes Chrome and Firefox enforce as
 * well. `__Host-Http-` is matched before the `__Host-` it starts with.
 */
function cookieNamePrefix(text: string): CookieNamePrefix | null {
  // Every prefix starts `__`: a name that does not is answered without a copy.
  if (text.charCodeAt(0) !== 95 || text.charCodeAt(1) !== 95) {
    return null;
  }

  const start = asciiLowercase(text.slice(0, '__host-http-'.length));

  if (start === '__host-http-') {
    return '__host-http-';
  }

  if (start.startsWith('__host-')) {
    return '__host-';
  }

  if (start.startsWith('__http-')) {
    return '__http-';
  }

  return start.startsWith('__secure-') ? '__secure-' : null;
}

const COOKIE_DATE_DELIMITER =
  /[\t\u0020-\u002f\u003b-\u0040\u005b-\u0060\u007b-\u007e]+/;
const COOKIE_DATE_TIME = /^(\d{1,2}):(\d{1,2}):(\d{1,2})(?:\D.*)?$/;
const COOKIE_DATE_DAY = /^(\d{1,2})(?:\D.*)?$/;
const COOKIE_DATE_YEAR = /^(\d{2,4})(?:\D.*)?$/;

/**
 * RFC 6265 §5.1.1's cookie-date algorithm: the time, day, month and year taken from the
 * first token of each shape, in UTC whatever zone is written. `new Date()` would read a
 * date with no zone - the asctime form - as local time, and `Expires=0` as the year 2000.
 * `undefined` when the value is not a cookie-date, so the attribute is ignored.
 */
function parseCookieDate(value: string): Date | undefined {
  let time: [number, number, number] | undefined;
  let day: number | undefined;
  let month: number | undefined;
  let year: number | undefined;

  for (const token of value.split(COOKIE_DATE_DELIMITER)) {
    if (token === '') {
      continue;
    }
    const timeMatch = time === undefined ? COOKIE_DATE_TIME.exec(token) : null;
    if (timeMatch) {
      time = [Number(timeMatch[1]), Number(timeMatch[2]), Number(timeMatch[3])];
      continue;
    }
    const dayMatch = day === undefined ? COOKIE_DATE_DAY.exec(token) : null;
    if (dayMatch) {
      day = Number(dayMatch[1]);
      continue;
    }
    if (month === undefined) {
      const index = monthIndexOf(token);
      if (index !== -1) {
        month = index;
        continue;
      }
    }
    const yearMatch = year === undefined ? COOKIE_DATE_YEAR.exec(token) : null;
    if (yearMatch) {
      year = Number(yearMatch[1]);
    }
  }

  if (
    time === undefined ||
    day === undefined ||
    month === undefined ||
    year === undefined
  ) {
    return undefined;
  }
  if (year >= 70 && year <= 99) {
    year += 1900;
  } else if (year >= 0 && year <= 69) {
    year += 2000;
  }
  const [hours, minutes, seconds] = time;
  if (year < 1601) {
    return undefined;
  }
  // A day the month does not have (31 February) is not a date, nor is a time past
  // 23:59:59.
  const moment = utcMoment(year, month, day, hours, minutes, seconds);
  return moment === undefined ? undefined : new Date(moment);
}

/** Construction options for {@link CookieJar}. */
export interface CookieJarOptions {
  /**
   * Adjustments to the Public Suffix List this jar scopes cookies with.
   *
   * The bundled list (from `tldts`, including its private section) is used as-is when
   * this is omitted, which is the right answer for public hosts. Supply `add` for
   * internal or multi-tenant domains the public list does not carry, and `remove` to
   * opt a suffix back out. Invalid entries throw from the constructor rather than being
   * ignored - see {@link PublicSuffixOverrides}.
   */
  publicSuffixes?: PublicSuffixOverrides;
  /**
   * Whether an `http:` or `ws:` request to a loopback host - `localhost`, a name under
   * `.localhost`, `127.0.0.0/8`, `[::1]` - counts as secure, so `Secure` cookies are kept
   * from and sent to it, as Chrome and Firefox treat it. Default `true`; `null` or omitted
   * is the default. Set `false` where a `Secure` cookie must only ever travel over
   * `https:` or `wss:` - a server whose resolver or proxy settings it cannot vouch for.
   */
  allowSecureOnLocal?: boolean | null;
}

/** How many names a jar's {@link CookieJar} domain normalization keeps at once. */
const MAX_NORMALIZED_DOMAINS = 64;

/**
 * The longest name a jar keeps the normal form of: a domain is at most 253 characters in
 * ASCII, and its Unicode form, before IDNA mapping, seldom twice that.
 */
const MAX_NORMALIZED_DOMAIN_LENGTH = 512;

/**
 * Shareable, standalone cookie jar.
 *
 * Cookies are bucketed by site - the registrable domain under the Public Suffix List
 * (via tldts) and the jar's overrides - for efficient URL lookup: only the buckets of the
 * request host's names are scanned instead of all stored cookies.
 *
 * Validation applied when storing from Set-Cookie headers:
 * - Rejects Domain= values that are recognized public suffixes, unless one names the
 *   request host itself, which keeps the cookie host-only. Both halves of the
 *   Public Suffix List count: ICANN (co.uk, com) and private (github.io, herokuapp.com,
 *   s3.amazonaws.com). Callers with internal or multi-tenant domains the public list
 *   does not carry can extend or trim the list per jar - see {@link CookieJarOptions}.
 * - Rejects Domain= values that are not a suffix of the request host, or that reach
 *   above the request host's site, as browsers reject them
 * - Strips leading dots from Domain= per RFC 6265
 * - Rejects a `Secure` cookie set by a non-secure request, and a non-`Secure` cookie
 *   set by one that would replace or evict a stored `Secure` cookie
 *   (RFC 6265bis "Leave Secure Cookies Alone")
 * - Enforces the `__Secure-` and `__Host-` name prefixes (RFC 6265bis), and the
 *   `__Http-` and `__Host-Http-` prefixes, as Chrome and Firefox do
 *
 * Growth is bounded as Chromium bounds it: past 180 cookies in a site, or 3300 in the
 * jar, expired cookies go first and then the least recently used, non-`Secure` before
 * `Secure`, down to 150 and 3000. The jar-wide limit evicts only cookies not used in the
 * last 30 days, as Chromium's does, so a flood of cookies from other sites cannot push
 * out a session in use; while more than 3000 have been used that recently, the jar holds
 * them all, bounded only by each site's 180, and its pass - the jar-wide removal of
 * expired cookies with it - does not run until some cookie may have gone 30 days unused.
 * Any store can evict a `Secure` cookie once no non-`Secure` one is left to go, as in
 * Chromium, so `Secure` cookies cannot fill a site and lock others out. Within a site a
 * flood of non-`Secure` cookies pushes them no lower than 150. The jar-wide limit passes
 * over a flood's cookies, just stored, so it can take `Secure` ones unused for 30 days
 * down to none. `Priority` is not read: every cookie evicts as Chromium's default
 * priority does.
 *
 * IPs are never treated as public suffixes. A bare single-label hostname - `localhost`,
 * `myapp` - is, so a cookie may not span one; per RFC 6265bis §5.5 a `Domain=` naming the
 * request host itself is still accepted, host-only, so a server on `http://localhost/`
 * setting `Domain=localhost` keeps working while `https://evil.localhost/` cannot claim
 * the shared name.
 */
export class CookieJar {
  // Outer key: the site - the registrable domain under the jar's suffix rules (e.g.
  //            'example.co.uk'), or the hostname itself for IPs and bare names like
  //            localhost (see `PublicSuffixResolver.registrableDomainFor`). One bucket
  //            is one site.
  // Inner key: `cookieKey`'s JSON of [name, domain, path, hostOnly], for deduplication.
  private buckets: Map<string, Map<string, StoredCookie>> = new Map();
  /**
   * The names {@link normalizeStoredDomain} normalized lately, with their normal form: a
   * pure answer, kept for at most {@link MAX_NORMALIZED_DOMAINS} names, least recently
   * used first in the map's order, the first one dropped to make room for another - so
   * names a caller supplies cannot grow it, and a name used often stays.
   */
  private readonly normalizedDomains = new Map<string, string>();

  /**
   * Each name a bucket's key sits under - the text after each dot in it - to the keys of
   * the buckets under that name, so the sites below a name are found without a scan of
   * the jar: `amazonaws.com` leads to `bucket.s3.amazonaws.com`, a site of its own behind
   * the nested suffix `s3.amazonaws.com`. Holds a key for exactly as long as `buckets`
   * does: written only where a bucket is created or deleted (`getOrCreateBucket`,
   * `deleteBucket`, `clearBuckets`), which are the only places `buckets` gains or loses a
   * key. Each key is filed under every name `namesAbove` gives for it, so the index holds
   * one entry per dot of each key, a trailing one aside - 100,000 sites under `com` are
   * 100,000 entries in one set.
   */
  private bucketKeysUnder: Map<string, Set<string>> = new Map();

  /** Every cookie in `buckets`, for the jar-wide limit: each store reads it. */
  private cookieCount = 0;

  /**
   * The list this jar scopes with. Held per-jar rather than reached for as a module
   * singleton so two jars in one process can disagree about a suffix, and so the
   * override lists are validated once at construction instead of on every store.
   */
  private readonly publicSuffixes: PublicSuffixResolver;
  /** See {@link CookieJarOptions.allowSecureOnLocal}. */
  private readonly allowSecureOnLocal: boolean;

  /** Counts stores and reads, so recency has a strict order within one millisecond. */
  private accessClock = 0;
  /** Counts first stores, so creation has a strict order within one millisecond. */
  private creationClock = 0;
  /**
   * The latest creation time a stored cookie has been given, since the jar was last
   * emptied. A cookie stored now - one with no `createdAt` - is created no earlier, as
   * browsers keep creation times in step with the order cookies are stored in: one stored
   * after the clock stepped back still sorts after those before it in the `Cookie` header.
   */
  private lastCreationTime = -Infinity;
  /**
   * No stored cookie was last used before this, as Chromium's `earliest_access_time_`: a
   * lower bound, so the jar-wide limit skips its pass - a scan of the whole jar - on every
   * store while no cookie can have gone 30 days unused.
   */
  private earliestAccessTime = Infinity;

  constructor(options?: CookieJarOptions) {
    assertOptionsObject(options, 'CookieJar options', true);
    assertKnownFields(
      options,
      fieldNames<CookieJarOptions>({
        publicSuffixes: true,
        allowSecureOnLocal: true,
      }),
      'CookieJar options',
    );
    // Read once, so the value checked is the one kept.
    const allowSecureOnLocal: unknown = options?.allowSecureOnLocal;
    if (
      !isNullish(allowSecureOnLocal) &&
      typeof allowSecureOnLocal !== 'boolean'
    ) {
      throw new TypeError(
        `CookieJar options allowSecureOnLocal must be a boolean (got ${describeValue(allowSecureOnLocal)})`,
      );
    }
    this.allowSecureOnLocal = allowSecureOnLocal ?? true;
    this.publicSuffixes = new PublicSuffixResolver(options?.publicSuffixes);
  }

  /**
   * Stores or updates a cookie. Returns false if the domain is missing or
   * not a valid hostname/IP (e.g. empty string, spaces, garbage input), or if the
   * cookie's expiry cannot be read: an `expires` that is not a `Date` (`null`
   * included) or is an `Invalid Date`, or a `maxAge` or `createdAt` that is not a
   * finite number. Such a cookie would compare
   * `now` against `NaN` in the expiry check, never be found expired, and be sent for
   * the life of the jar - see {@link fromJSON}. A `lastAccessedAt` or `firstCreatedAt`
   * that is not a finite number is refused too.
   *
   * Also returns false for a name or value that cannot be written into a `Cookie` header
   * as one cookie-pair: a name that holds `=`, `;` or a control character other than a
   * tab, or starts or ends with a space or tab (one inside it is kept, as RFC 6265bis
   * keeps it), or a value holding `;` or a control character other than a tab or starting
   * or ending with a space or tab, or a name and value together longer than 4096
   * characters, the limit a `Set-Cookie` is held to, or a name or value with a character
   * above U+00FF, which a header cannot carry. A name may be empty - a nameless
   * cookie, sent as its value alone - when the value is not empty and does not start with
   * a name prefix (`__Secure-`, `__Host-`, `__Http-`, `__Host-Http-`). The header is
   * built as `name=value` pairs joined by `; `, so a value of `x; other=evil` would be
   * sent as two cookies, and a CR LF would be a
   * header injection. The Set-Cookie parser cannot produce these - it splits on `;`
   * first - so this covers the programmatic path and a persisted jar that was edited or
   * tampered with.
   *
   * Valid domains include: hostnames (example.com, localhost, myapp.test),
   * IPv4 (127.0.0.1), and IPv6, bracketed or bare ([::1] or ::1), which is stored and
   * returned bare (`::1`), unlike `URL#hostname` (`[::1]`). One trailing dot is kept as part of the host:
   * `example.com.` is stored, sent and cleared apart from `example.com`, as a request host
   * keeps it (RFC 6265bis §5.1.2). An IPv4 address with one (`127.0.0.1.`) is refused,
   * since the URL parser reads it as the address and no request host is that string.
   *
   * Also returns false for a cookie that is already expired: it is not stored, and the
   * stored cookie of the same name, domain, path and host-only flag is deleted, as an
   * expired `Set-Cookie` deletes it. A domain cookie for an IP address is stored
   * host-only, as an address's own cookies are. One whose domain is a public suffix
   * under the jar's list is stored host-only, as a `Set-Cookie` naming the suffix from
   * that host itself is, and replaces the cookie such a `Set-Cookie` stored.
   *
   * Also returns false for a cookie the limits evict as it is stored: once a site passes
   * 180 cookies, a non-`Secure` one beside 150 or more `Secure` ones goes before they do.
   * See {@link CookieJar}.
   *
   * The jar stores its own copy of the cookie. To change a stored cookie - its value,
   * say - call `setCookie` again with the same name, domain, path and `hostOnly`.
   *
   * For server responses use parseSetCookieHeader — it also enforces PSL
   * validation and domain-suffix checks on top of the syntax check here.
   */
  public setCookie(cookie: CookieInput): boolean {
    return this.storeCookie(cookie);
  }

  /**
   * Returns copies of all stored cookies (including possibly expired ones — call
   * clearExpiredCookies first if needed). Writing to a returned cookie does not change
   * the jar; use `setCookie` to update one.
   */
  public getAllCookies(): Cookie[] {
    const result: Cookie[] = [];

    for (const bucket of this.buckets.values()) {
      for (const stored of bucket.values()) {
        result.push(copyCookie(stored.cookie));
      }
    }

    return result;
  }

  /**
   * Returns the named cookie applicable for the given URL (domain + path
   * matching, unexpired), or undefined.
   *
   * Applies the same rules as getCookiesFor — domain, path, and expiry are all checked —
   * and returns a copy of the stored cookie for the same reason.
   */
  public getCookieFor(name: string, url: string): Cookie | undefined {
    // No cookie has a name that is not a string: `undefined`, a config value left unset,
    // is not "any name", which is what it means to `collectCookies`.
    if (typeof name !== 'string') {
      return undefined;
    }

    // As `getCookieHeaderString` does: an overriding `getCookiesFor` is asked.
    const getCookiesFor = this.overrideOf('getCookiesFor');

    if (getCookiesFor !== CLASS_METHOD) {
      return Reflect.apply(getCookiesFor, this, [url]).find(
        (cookie) => cookie.name === name,
      );
    }

    const [first] = this.collectCookies(url, name);

    if (first === undefined) {
      return undefined;
    }

    first.lastAccess = ++this.accessClock;
    first.lastAccessTime = Date.now();
    // Lowered too when the clock has stepped back, so it stays a lower bound.
    this.earliestAccessTime = Math.min(
      this.earliestAccessTime,
      first.lastAccessTime,
    );

    return copyCookie(first.cookie);
  }

  /**
   * Returns all domains that have cookies stored, with a count per domain.
   * Domains are stored in canonical form (lowercase hostnames; normalized IP literals),
   * a trailing dot kept: `example.com.` is listed apart from `example.com`.
   */
  public getStoredDomains(): Array<{ domain: string; count: number }> {
    const counts = new Map<string, number>();

    for (const bucket of this.buckets.values()) {
      for (const { preparedDomain } of bucket.values()) {
        const { host } = preparedDomain;

        counts.set(host, (counts.get(host) ?? 0) + 1);
      }
    }

    return Array.from(counts.entries()).map(([domain, count]) => ({
      domain,
      count,
    }));
  }

  /**
   * Parses a Set-Cookie header string and stores the resulting cookie.
   * The request URL is used to infer and validate the domain (PSL + suffix checks). A URL
   * whose scheme is not `http:`, `https:`, `ws:` or `wss:` stores nothing, as browsers
   * store nothing from one.
   *
   * @throws {TypeError} When `header` is not a string - one `Set-Cookie` line, not an
   *         array of them (see {@link processResponseHeaders}).
   */
  public parseSetCookieHeader(header: string, url: string): void {
    // One line, as `processResponseHeaders` reads each: an array of lines (Node's
    // `set-cookie`) would otherwise fail with the engine's own error.
    const candidate: unknown = header;
    if (typeof candidate !== 'string') {
      throw new TypeError(
        `CookieJar parseSetCookieHeader header must be a string (got ${Array.isArray(candidate) ? 'an array' : describeValue(candidate)})`,
      );
    }

    const parsed = this.parseCookieString(header);

    if (!parsed) {
      return;
    }

    this.storeParsed(parsed, url);
  }

  /**
   * Processes all Set-Cookie headers from a response headers object: a plain object of
   * header names to values, its `set-cookie` lines read under any capitalization, in the
   * order they appear (as `HTTPClient` merges them). Only those lines are read; other
   * headers are not this method's to check, so an adapter's headers, a number among
   * them, are taken as they are.
   *
   * @throws {TypeError} When `headers` is not a plain object - a `Headers` or `Map`
   *         keeps its entries where this cannot read them, and every cookie in it would
   *         be silently dropped - or a `set-cookie` line is not a string.
   */
  public processResponseHeaders(
    headers: AdapterResponseHeaders,
    url: string,
  ): void {
    assertHeaderRecord(headers, 'CookieJar processResponseHeaders headers');

    // Every line checked before any is stored, so a refused call leaves the jar as it
    // found it rather than holding the cookies that came before the bad line.
    const lines: string[] = [];
    // By name, each value read only once its name is `set-cookie`: another header's
    // getter is not run, so one that throws does not cost the response its cookies.
    for (const name of Object.keys(headers)) {
      if (asciiLowercase(name) !== 'set-cookie') {
        continue;
      }

      const raw = headers[name];
      if (isNullish(raw)) {
        continue;
      }

      // Copied by index (see `copyArrayValue`), not through the array's own iterator,
      // which could yield lines it does not hold.
      const given = Array.isArray(raw)
        ? copyArrayValue(
            raw as unknown[],
            'CookieJar processResponseHeaders set-cookie',
          )
        : [raw];
      // Its own entries, not every index: a hole is skipped as an `undefined` line is,
      // and a sparse list's length is not walked.
      forEachOwnIndex(given, given.length, (index) => {
        const line = given[index];
        if (isNullish(line) || line === '') {
          return;
        }

        if (typeof line !== 'string') {
          throw new TypeError(
            `CookieJar processResponseHeaders set-cookie line is not a string (got ${describeValue(line)})`,
          );
        }

        lines.push(line);
      });
    }

    for (const line of lines) {
      this.parseSetCookieHeader(line, url);
    }
  }

  /**
   * Returns cookies applicable for the given URL (domain + path matching, unexpired).
   * Cookies with the Secure attribute are omitted unless the request is secure - `https:`
   * or `wss:`, or a loopback host over `http:` or `ws:`, as browsers count one (RFC 6265
   * §5.4; see `isSecureRequest`). A URL whose scheme is not `http:`, `https:`, `ws:` or
   * `wss:` is sent none, as browsers send none.
   *
   * Scans the URL and ancestor-domain buckets, including parents above nested
   * private suffixes, instead of scanning all cookies.
   *
   * Returns copies, so writing to a returned cookie does not change the jar; use
   * `setCookie` to update a stored cookie.
   */
  public getCookiesFor(url: string): Cookie[] {
    return this.readCookies(url).map((stored) => copyCookie(stored.cookie));
  }

  /**
   * Returns a `Cookie: name=value; name2=value2` string for the given URL: the cookies
   * `getCookiesFor` returns, in its order, so expired cookies are never included (same
   * as RFC behavior on the wire).
   */
  public getCookieHeaderString(url: string): string {
    // A subclass that overrides `getCookiesFor` - to filter what is sent, say - is asked,
    // so the header holds what it answers. Otherwise read from the stored cookies, not
    // copies: only their names and values are used.
    const getCookiesFor = this.overrideOf('getCookiesFor');
    const cookies =
      getCookiesFor === CLASS_METHOD
        ? this.readCookies(url).map(({ cookie }) => cookie)
        : Reflect.apply(getCookiesFor, this, [url]);

    // A nameless cookie goes out as its value alone, as browsers send it.
    return cookies
      .map((cookie) =>
        cookie.name === '' ? cookie.value : `${cookie.name}=${cookie.value}`,
      )
      .join('; ');
  }

  /**
   * Removes expired cookies. Returns the number of cookies removed. Reading a URL's
   * cookies removes the expired ones in the sites it scans, and the site limit removes a
   * site's when it is reached, so this is only needed to purge the sites no longer
   * requested. The jar-wide limit removes them only once it has cookies 30 days unused to
   * evict.
   */
  public clearExpiredCookies(): number {
    const now = Date.now();
    let count = 0;

    for (const [site, bucket] of this.buckets) {
      for (const [key, stored] of bucket) {
        if (this.isExpired(stored, now)) {
          this.deleteStored(bucket, key);
          count++;
        }
      }

      this.pruneEmptyBucket(site);
    }

    return count;
  }

  /**
   * Removes cookies from the jar.
   *
   * - `clear()` — removes everything
   * - `clear(host, 'hostname')` — removes cookies stored for exactly that hostname,
   *   leaving other subdomains untouched. e.g. `clear('api.example.com', 'hostname')`
   *   does not touch cookies stored for `example.com`.
   * - `clear(host, 'domain')` — removes all cookies for the entire domain family
   *   (the host's registrable domain + all subdomains). e.g.
   *   `clear('api.example.com', 'domain')` clears every cookie stored for `example.com`
   *   or a host under it, and `clear('github.io', 'domain')` every `*.github.io` site's
   *   cookies. A site behind a nested private suffix is its own domain and is not cleared
   *   with its parent: `clear('amazonaws.com', 'domain')` leaves
   *   `bucket.s3.amazonaws.com`'s cookies. The registrable domain is read under the jar's
   *   `publicSuffixes`, removals included: with `herokuapp.com` removed,
   *   `clear('mine.herokuapp.com', 'domain')` clears every `*.herokuapp.com` cookie, as
   *   `herokuapp.com` is then the site, and with `com` removed,
   *   `clear('x.example.com', 'domain')` clears every `.com` cookie but those stored at
   *   or under a suffix still listed, such as `blogspot.com` and `app.blogspot.com`. With
   *   `uk` removed, `co.uk` is still a suffix, so `clear('x.co.uk', 'domain')` leaves
   *   `y.co.uk`'s cookies and a `Domain=uk` one. A removed suffix named itself clears its
   *   site, as a host under it does, and is cleared whole, as a listed one is:
   *   `clear('uk', 'domain')` clears every `.uk` cookie, and `clear('com', 'domain')`
   *   with `com` removed every `.com` one, `app.blogspot.com`'s and
   *   `bucket.s3.amazonaws.com`'s included. With `s3.amazonaws.com` removed,
   *   `clear('s3.amazonaws.com', 'domain')` clears every `amazonaws.com` cookie, as
   *   `clear('bucket.s3.amazonaws.com', 'domain')` does.
   *
   * A `host` that is not a non-empty string, or a `scope` that is not one of the two,
   * throws: only a call with no arguments at all clears everything.
   */
  public clear(): number;
  public clear(host: string, scope: 'hostname' | 'domain'): number;
  public clear(
    ...args: [] | [host: string, scope: 'hostname' | 'domain']
  ): number {
    if (args.length === 0) {
      const count = this.cookieCount;
      this.clearBuckets();
      this.cookieCount = 0;
      this.earliestAccessTime = Infinity;
      this.lastCreationTime = -Infinity;
      return count;
    }

    // Both refused rather than read loosely. Read loosely, a `host` that is `undefined` -
    // a config value left unset - would wipe the whole jar whatever scope came with it,
    // and a missing or misspelled `scope` (`'Domain'`) would clear by hostname and
    // quietly leave the domain's other cookies in place.
    const [host, scope] = args as unknown[];
    if (typeof host !== 'string' || isBlankText(host)) {
      const got =
        typeof host !== 'string'
          ? describeValue(host)
          : host === ''
            ? 'an empty string'
            : 'a blank string';
      throw new TypeError(
        `CookieJar.clear() host must be a non-empty string (got ${got})`,
      );
    }

    if (scope !== 'hostname' && scope !== 'domain') {
      throw new TypeError(
        `CookieJar.clear() scope must be 'hostname' or 'domain' (got ${typeof scope === 'string' ? 'an unknown scope' : describeValue(scope)})`,
      );
    }

    const normalizedHost = this.normalizeStoredDomain(host);

    if (!normalizedHost) {
      return 0;
    }

    const site = this.siteFor(normalizedHost);

    if (scope === 'domain') {
      // The host's site, which is the one bucket: with `com` removed,
      // `clear('x.example.com', 'domain')` clears every cookie of the `com` site and
      // leaves `app.blogspot.com`, a site of its own behind `blogspot.com`. A removed
      // suffix named itself clears its site too, so it never clears less than a host
      // under it: with `s3.amazonaws.com` removed, its site is `amazonaws.com`.
      // A suffix named itself, listed or removed, also clears each site under it, as
      // each is a bucket of its own - `clear('github.io', 'domain')` or
      // `clear('localhost', 'domain')` clears them all, and `clear('com', 'domain')`
      // with `com` removed reaches `app.blogspot.com` too. Those `bucketKeysUnder`
      // files under it are taken as a list first, since deleting a bucket deletes its
      // key from that index.
      const keys =
        this.isRemovedSuffix(normalizedHost) ||
        this.isPublicSuffix(normalizedHost)
          ? [site, ...(this.bucketKeysUnder.get(normalizedHost) ?? [])]
          : [site];
      let count = 0;

      for (const key of keys) {
        const size = this.buckets.get(key)?.size ?? 0;
        count += size;
        this.cookieCount -= size;
        this.deleteBucket(key);
      }

      return count;
    } else {
      const bucket = this.buckets.get(site);

      if (!bucket) {
        return 0;
      }

      let count = 0;

      for (const [key, stored] of bucket) {
        if (stored.preparedDomain.host === normalizedHost) {
          this.deleteStored(bucket, key);
          count++;
        }
      }

      this.pruneEmptyBucket(site);
      return count;
    }
  }

  /**
   * Serializes copies of the stored cookies.
   *
   * Listed in creation order, the order the `Cookie` header sends cookies of one path
   * length in, each with its creation time saved as `firstCreatedAt` where it differs
   * from `createdAt` (a replaced cookie's first one, or a time the clock had stepped back
   * from; see {@link Cookie.firstCreatedAt}). A restore stores them in that order, so
   * cookies created in the same millisecond keep their place in the header.
   *
   * Each cookie carries the time it was last used as `lastAccessedAt`: a restore orders
   * recency by that time, and cookies that share one by payload order - creation order,
   * not the order they were used in within that millisecond, which is not saved, as
   * browsers save only the time (the cookies one request sends share one). A restored jar
   * keeps the cookies used in the last 30 days safe from its jar-wide limit, and only
   * those, and evicts the least recently used first - during the restore too, which
   * stores them least recently used first.
   *
   * The cookies saved are the ones {@link getAllCookies} lists, so a subclass that
   * overrides it - to keep session cookies out of storage, say - decides what is saved.
   * Each is saved as stored, with its stored metadata: a listed cookie is matched to the
   * stored one of the same name, domain, path and host-only flag, and one that matches
   * none is left out. So is one listed with any field changed from the stored cookie's -
   * a value redacted, say - as it cannot be saved as listed with that metadata, and saved
   * as stored it would write what the override took out.
   */
  public toJSON(): CookieJarJSON {
    // Matched only for a jar whose `getAllCookies` is overridden: the class's own lists
    // every stored cookie, so the rest are saved as they are.
    const getAllCookies = this.overrideOf('getAllCookies');
    const listed =
      getAllCookies === CLASS_METHOD
        ? undefined
        : this.listedCookies(Reflect.apply(getAllCookies, this, []));
    const stored: StoredCookie[] = [];

    for (const bucket of this.buckets.values()) {
      for (const [key, entry] of bucket) {
        if (listed === undefined || isListedAsStored(listed.get(key), entry)) {
          stored.push(entry);
        }
      }
    }

    stored.sort(byCreation);

    return {
      cookies: stored.map((entry) => ({
        ...copyCookie(entry.cookie),
        lastAccessedAt: entry.lastAccessTime,
        ...(entry.creationTime === entry.cookie.createdAt
          ? {}
          : { firstCreatedAt: entry.creationTime }),
      })),
    };
  }

  /**
   * Restores a jar from serialized JSON.
   *
   * `setCookie` refuses a cookie with a missing or invalid domain and says so by returning
   * `false`. A restore reports those refusals through its count, as every other mutator on
   * this class (`clear`, `clearExpiredCookies`, `setCookie`) reports what it did, so a
   * persisted jar that comes back short says so.
   *
   * The payload is read in full before the jar is touched, and each cookie is copied
   * rather than taken. A payload with no `cookies` or a `null` entry therefore throws
   * while the jar still holds what it had, rather than after emptying it. Frozen entries
   * are accepted because each entry is copied before modification, and a caller's own
   * array of cookies never has `Date` objects written into it.
   *
   * A restore *replaces*: once the payload has been read, the jar is emptied and refilled
   * with whatever `setCookie` accepts. A well-formed payload whose cookies are all refused
   * - every domain missing, say - therefore returns `0` and leaves an empty jar, not the
   * cookies that were there before. Only a payload that cannot be read at all leaves the
   * jar untouched. Snapshot with `toJSON()` first if a short restore should be rolled back.
   *
   * A cookie whose `expires` cannot be read as a date is refused the same way a cookie
   * with a bad domain is: left out of the jar and out of the count. Restored as
   * `new Date('garbage')` it would be an `Invalid Date`, which is truthy, so `isExpired`
   * would compare `now` against `NaN`, never find it greater, and send the cookie for the
   * life of the jar without ever purging it - one corrupt date in a persisted jar would
   * make an immortal cookie. Refused rather than restored as a session cookie,
   * because a cookie that was persisted with an expiry was not a session cookie, and
   * the header parser drops an unreadable `Expires` attribute for the same reason.
   * Here `null` - what `JSON.stringify` writes for an `Invalid Date` - and `undefined`
   * mean no expiry: `fromJSON` restores a `null` as absent. That is this method's own
   * reading of persisted data; `setCookie` refuses a `null` expiry field.
   *
   * The same refusal covers the other half of the expiry model: a `maxAge` or a
   * `createdAt` that is not a finite number - a string, `NaN`, an object - would make
   * `createdAt + maxAge * 1000` come out `NaN` and the cookie just as immortal, and
   * `maxAge` wins over `expires`, so a sound `expires` beside a corrupt `maxAge` would
   * not save it. `setCookie` refuses those the way it refuses a bad domain. A `null`
   * `maxAge` or `createdAt` reads as absent, as a `null` `expires` does. A positive
   * `maxAge` with no `createdAt` is refused here: nothing says when it started, and
   * counting from the restore would bring back a cookie long expired.
   *
   * An entry with a field that cannot be read at all - a getter that throws - is refused
   * the same way. A `Date` is read by its time, whatever `getTime` it carries.
   *
   * A `domain` with a trailing dot is restored as written, as `setCookie` stores it: a
   * persisted `example.com.` cookie goes only to `example.com.` and hosts under it, not
   * to `example.com`. Folding it would send a cookie to a host that never set it.
   *
   * A cookie that has expired by the time it is restored is left out of the jar and out
   * of the count, as `setCookie` leaves it out.
   *
   * Entries are applied in payload order, as one `setCookie` after another: of entries
   * with the same name, domain, path and host-only flag, the last replaces the others,
   * or deletes the cookie when it has expired, however recently each was used. The jar's
   * limits then apply once to all that is left, wherever it sits in the payload: each
   * site to its own, then the jar to its, each in the jar's eviction order - cookies that
   * are not `Secure` first, then `Secure` ones, each least recently used first - so a
   * newer ordinary cookie can go before an older `Secure` one (see {@link CookieJar}). A
   * payload saved before the limits existed can hold more than a site's limit, and is
   * trimmed so.
   *
   * Entries are stored as they were saved, not offered to `setCookie`: a subclass that
   * overrides it to refuse some cookies overrides this as well to refuse them here.
   *
   * @returns How many cookies the jar holds once restored. Compare against
   *          `data.cookies.length` to learn whether any were refused; entries of the same
   *          identity are one cookie, the last in the payload.
   * @throws {TypeError} When `data.cookies` cannot be read or is not an array, its length
   *         cannot be read, or it holds a non-object or an element that cannot be read. The
   *         jar is left as it was.
   */
  public fromJSON(data: CookieJarJSON): number {
    // In a `try`, as the length and elements below are: `data` is the caller's, and a
    // `cookies` getter that throws is an unreadable payload, refused as one.
    let cookies: unknown;

    try {
      cookies = data?.cookies;
    } catch {
      throw new TypeError('CookieJar.fromJSON: data.cookies cannot be read');
    }

    if (!Array.isArray(cookies)) {
      throw new TypeError('CookieJar.fromJSON: data.cookies must be an array');
    }

    // Read once, in a `try`: a `Proxy` over an array passes `Array.isArray`, and its
    // `length` getter can throw - or answer one an array cannot have, refused as well.
    let rawLength: unknown;

    try {
      rawLength = cookies.length;
    } catch {
      throw new TypeError('CookieJar.fromJSON: data.cookies cannot be read');
    }

    const length = assertArrayLength(
      rawLength,
      'CookieJar.fromJSON: data.cookies',
      MAX_COPIED_ARRAY_LENGTH,
    );

    const prepared: Cookie[] = [];

    // By index, each element read in a `try`: the array is the caller's, and an element
    // getter that throws is an unreadable payload, refused as one. Not the array's own
    // `entries`, which the caller's array may replace. Its own entries only: a hole -
    // one its prototype fills included - is no cookie.
    for (let index = 0; index < length; index++) {
      let entry: unknown;

      try {
        entry = readCopiedIndex(cookies, index);
      } catch {
        entry = undefined;
      }

      if (entry === null || typeof entry !== 'object') {
        throw new TypeError(
          `CookieJar.fromJSON: data.cookies[${String(index)}] is not a cookie`,
        );
      }

      // Each field read once, into a copy: an entry whose fields cannot be read - a getter
      // that throws - is refused as `setCookie` refuses one, and counted out of the total.
      let cookie: Cookie;

      try {
        cookie = { ...(entry as Cookie) };
      } catch {
        continue;
      }

      const rawExpires: unknown = cookie.expires;

      // A `null` field reads as absent, as a `null` expiry does; any other value
      // `setCookie` cannot store is refused there, and counted out of the total. Absent,
      // `createdAt` is `Date.now()`, injected by `setCookie` (a cookie with a positive
      // `maxAge` and no `createdAt` is dropped below, as its expiry cannot be placed);
      // `lastAccessedAt` counts the cookie as used at the restore, so a payload saved
      // before the jar wrote it keeps every cookie safe from the jar-wide limit for 30
      // days; and `firstCreatedAt` lets the cookie's own `createdAt` place it in the
      // `Cookie` header.
      for (const field of [
        'createdAt',
        'maxAge',
        'lastAccessedAt',
        'firstCreatedAt',
        'path',
        'secure',
        'hostOnly',
        'httpOnly',
        'sameSite',
      ] as const) {
        if ((cookie[field] as unknown) === null) {
          delete (cookie as Partial<Cookie>)[field];
        }
      }

      // Above zero only: a `maxAge` of zero or less has expired whenever it started, and
      // deletes its stored twin as `setCookie` has it.
      if (
        typeof cookie.maxAge === 'number' &&
        cookie.maxAge > 0 &&
        (cookie.createdAt as unknown) === undefined
      ) {
        continue;
      }

      if (rawExpires === undefined || rawExpires === null) {
        delete cookie.expires;
      } else {
        // A `Date` is read by its time, not a `getTime` it carries itself, and from any
        // realm; a string or number is parsed. Anything else - `new Date(true)` would read
        // as 1 ms past the epoch - and one that cannot be read is refused: see above.
        let expires: Date;

        try {
          expires =
            typeof rawExpires === 'string' || typeof rawExpires === 'number'
              ? new Date(rawExpires)
              : new Date(Date.prototype.getTime.call(rawExpires));
        } catch {
          continue;
        }

        if (Number.isNaN(expires.getTime())) {
          continue;
        }

        cookie.expires = expires;
      }

      prepared.push(cookie);
    }

    this.clearBuckets();
    this.cookieCount = 0;
    this.earliestAccessTime = Infinity;
    this.lastCreationTime = -Infinity;

    // Applied in payload order with the limits held, as one `setCookie` after another
    // would apply them: a later entry of the same identity replaces an earlier one, or
    // deletes it when it has expired, however recently either was used. Each keeps its
    // place in the payload, its creation order, as the order it was created in.
    const firstOrder = this.creationClock;
    this.creationClock += prepared.length;

    for (const [index, cookie] of prepared.entries()) {
      this.storeCookie(cookie, undefined, firstOrder + index + 1);
    }

    // Then stored again least recently used first, so the access clock orders them as the
    // saved jar's did, and only then each site held to its own limit, once, over all of
    // its cookies: its eviction order - those that are not `Secure` first, then the rest,
    // each least recently used first - is applied to the whole site, which a pass run
    // while it was still being filed would apply only to the cookies filed so far (a
    // payload saved by 0.1.0, which had no limit, or a site a public suffix override no
    // longer splits, can hold more than one site's limit). Then the jar to its limit once,
    // over every site at once, as the jar's next store would hold it - a crowded site's
    // own trim is not preempted by the jar-wide pass, which would take that site's
    // cookies, and others' `Secure` ones, that the trim leaves no need to. Cookies used at
    // one time keep payload order: the access clock counted them in it.
    const survivors: Array<{
      site: string;
      key: string;
      stored: StoredCookie;
    }> = [];

    for (const [site, bucket] of this.buckets) {
      for (const [key, stored] of bucket) {
        survivors.push({ site, key, stored });
      }
    }

    survivors.sort((a, b) => byLeastRecentlyUsed(a.stored, b.stored));
    this.clearBuckets();
    this.cookieCount = 0;
    this.earliestAccessTime = Infinity;

    for (const { site, key, stored } of survivors) {
      this.fileStored(site, key, stored);
    }
    for (const site of [...this.buckets.keys()]) {
      this.enforceSiteLimit(site);
    }
    this.enforceJarLimit();

    // What the jar holds once every entry is stored, not each entry `setCookie` took: an
    // entry of the same identity stored after another replaces it, or deletes it when it
    // has expired, and neither leaves two cookies behind.
    return this.cookieCount;
  }

  // --- Private helpers ---

  /**
   * {@link setCookie}, with what {@link storeParsed} has already worked out for the
   * cookie's normalized domain - its site, and whether it is kept for that host alone -
   * so a `Set-Cookie` with a `Domain` looks neither up again. A cookie `fromJSON` restores,
   * with its `restoredCreationOrder`, is stored with the limits held: `fromJSON` applies
   * them once the payload is in, least recently used first, so they evict the stalest.
   */
  private storeCookie(
    cookie: CookieInput,
    known?: KnownDomainScope,
    restoredCreationOrder?: number,
  ): boolean {
    // Copied before any field is read, so every check below and the object that is stored
    // see the same values: the argument is the caller's object and may carry accessors.
    let input: CookieInput;

    try {
      input = { ...cookie };
    } catch {
      return false;
    }

    const rawDomain = input.domain ?? '';

    if (typeof rawDomain !== 'string') {
      return false;
    }

    const domain = this.normalizeStoredDomain(rawDomain);

    if (domain === '') {
      return false;
    }

    // The jar's own `Date`, read once by its time: the caller's stays theirs, so setting
    // it later cannot move the stored expiry past the lifetime cap, and one made in
    // another realm (a `vm` context, an iframe) is stored as a same-realm one.
    if (input.expires !== undefined) {
      try {
        input.expires = new Date(Date.prototype.getTime.call(input.expires));
      } catch {
        return false;
      }
    }

    // Capped as a `Set-Cookie` is (RFC 6265bis's 400 days), from the cookie's own
    // creation: a cookie restored through `fromJSON` with a 10-year lifetime would
    // otherwise keep it. Only an absent `createdAt` is now; a `null` is refused.
    const now = Date.now();
    const rawLastAccessedAt: unknown = input.lastAccessedAt;

    // A finite time or absent, as `createdAt` is: one that is not would read as never used,
    // or as used forever. A time later than now is now, so a restored jar cannot keep a
    // cookie safe from the jar-wide limit for longer than 30 days from its restore.
    if (
      rawLastAccessedAt !== undefined &&
      (typeof rawLastAccessedAt !== 'number' ||
        !Number.isFinite(rawLastAccessedAt))
    ) {
      return false;
    }

    const lastAccessTime = Math.min(rawLastAccessedAt ?? now, now);
    const rawFirstCreatedAt: unknown = input.firstCreatedAt;

    if (
      rawFirstCreatedAt !== undefined &&
      (typeof rawFirstCreatedAt !== 'number' ||
        !Number.isFinite(rawFirstCreatedAt))
    ) {
      return false;
    }

    const lifetime = cookieLifetime(
      input.createdAt === undefined ? now : input.createdAt,
      input.maxAge,
      input.expires?.getTime(),
      now,
    );

    if (lifetime === null) {
      return false;
    }

    const { createdAt } = lifetime;

    // Booleans or absent: the send path reads `secure` and `hostOnly` as `true` or not,
    // so a `secure: 'yes'` would be reported as set and still be sent over `http:`.
    for (const flag of ['secure', 'hostOnly', 'httpOnly'] as const) {
      const value: unknown = input[flag];
      if (value !== undefined && typeof value !== 'boolean') {
        return false;
      }
    }

    // One of the three a `Set-Cookie` can store, or absent.
    if (
      input.sameSite !== undefined &&
      input.sameSite !== 'Strict' &&
      input.sameSite !== 'Lax' &&
      input.sameSite !== 'None'
    ) {
      return false;
    }

    if (!this.hasWritableNameAndValue(input)) {
      return false;
    }

    // A string or absent: anything else is a corrupt field, refused as a corrupt flag is,
    // rather than read as the widest path.
    if (input.path !== undefined && typeof input.path !== 'string') {
      return false;
    }

    // Match the Set-Cookie path parser: an absent, empty, or non-absolute path uses the
    // default root path. Besides keeping persisted/programmatic cookies canonical, this
    // avoids retaining a path representation the send-side matcher never produces.
    const path =
      typeof input.path === 'string' && input.path.startsWith('/')
        ? input.path
        : '/';

    // Read once: it runs the public-suffix lookup and an IP literal parse.
    const isHostOnly =
      input.hostOnly === true ||
      (known?.isHostOnlyDomain ?? this.isHostOnlyDomain(domain));

    // The prefix rules need no request URL, so they hold here too: a `__Host-session`
    // with `hostOnly` cleared - a persisted jar tampered with - would otherwise be
    // restored through `fromJSON` and sent to every subdomain, carrying a name that
    // promises a server it was set host-only, over `https:`, at `/`.
    if (
      !this.hasValidNamePrefix({
        name: input.name,
        value: input.value,
        secure: input.secure,
        httpOnly: input.httpOnly,
        // `Domain` absent means host-only; on this path that is the `hostOnly` flag, or a
        // domain that is stored host-only whatever it says (see below).
        domain: isHostOnly ? undefined : domain,
        path,
      })
    ) {
      return false;
    }
    const site = known?.site ?? this.siteFor(domain);

    // The cookie's own fields only, so what is stored, listed by `getAllCookies()` and
    // saved by `toJSON()` is a cookie and holds nothing else of the caller's.
    const stored: Cookie = {
      name: input.name,
      value: input.value,
      createdAt,
      domain,
      path,
    };

    for (const field of [
      'hostOnly',
      'expires',
      'maxAge',
      'secure',
      'httpOnly',
      'sameSite',
    ] as const) {
      this.copyIfPresent(input, stored, field);
    }

    // A domain cookie for a public suffix or an IP address is kept for that host alone, as
    // a `Set-Cookie` naming the suffix or address from the host itself is (RFC 6265bis
    // §5.5, and browsers for an address): stored host-only, and so filed under the same
    // key as that `Set-Cookie`'s cookie, which replaces and deletes it. A jar saved under
    // another suffix list can hold one, and any persisted jar can hold an address's
    // `Domain=` cookie as a domain cookie.
    if (isHostOnly) {
      stored.hostOnly = true;
    }

    applyLifetime(stored, lifetime);

    const key = this.cookieKey(
      stored.name,
      domain,
      path,
      stored.hostOnly === true,
    );

    // Already expired: not stored, and the stored cookie it names is deleted, as an
    // expired `Set-Cookie` deletes it (RFC 6265 §5.3 step 11). `false`, so `fromJSON`
    // counts it out of what it restored.
    if (now >= lifetime.expiresAt) {
      this.deleteStored(this.buckets.get(site), key);
      this.pruneEmptyBucket(site);
      return false;
    }
    // A replacement keeps the creation time of the cookie it replaces (RFC 6265 §5.3
    // step 11.3), which orders the `Cookie` header; `createdAt` stays the new cookie's
    // own, the base of its `Max-Age`.
    // Not an expired one still waiting to be purged: it was already gone (§5.3 step 11
    // reads the store, from which an expired cookie has been evicted), so the new cookie
    // takes its own place. Judged at `now`, the time the new cookie is stored at.
    const replaced = this.buckets.get(site)?.get(key);
    const isReplacing =
      replaced !== undefined && !this.isExpired(replaced, now);
    // With none in force, a restored cookie's own first creation (see `firstCreatedAt`),
    // which may be later than `createdAt`: a time later than now is now, as `createdAt`'s
    // is, so no payload can set the jar's creation clock ahead (see `lastCreationTime`).
    // Cookies a restore so places in one millisecond keep the order it stores them in.
    // A cookie stored now is created no earlier than any before it.
    const creationTime = isReplacing
      ? replaced.creationTime
      : rawFirstCreatedAt !== undefined
        ? Math.min(rawFirstCreatedAt, now)
        : input.createdAt === undefined
          ? Math.max(createdAt, this.lastCreationTime)
          : createdAt;
    // A restored cookie's from its place in the payload (see `fromJSON`).
    const creationOrder = isReplacing
      ? replaced.creationOrder
      : (restoredCreationOrder ?? ++this.creationClock);

    this.fileStored(site, key, {
      cookie: stored,
      // `domain` is in its normal form already, so matching it normalizes nothing.
      preparedDomain: {
        host: domain,
        canonicalIP: this.tryCanonicalIPLiteral(domain),
        normalized: domain,
      },
      creationTime,
      creationOrder,
      lastAccess: 0,
      lastAccessTime,
      expiresAt: lifetime.expiresAt,
    });
    this.lastCreationTime = Math.max(this.lastCreationTime, creationTime);

    if (restoredCreationOrder === undefined) {
      this.enforceLimits(site);
    }

    return this.buckets.get(site)?.has(key) === true;
  }

  /**
   * Files `stored` under `site` and `key`, replacing what is there, as used last by the
   * access clock, and keeps the jar's count and earliest use with it. The limits are the
   * caller's to apply.
   */
  private fileStored(site: string, key: string, stored: StoredCookie): void {
    const bucket = this.getOrCreateBucket(site);

    if (!bucket.has(key)) {
      this.cookieCount++;
    }

    stored.lastAccess = ++this.accessClock;
    bucket.set(key, stored);
    this.earliestAccessTime = Math.min(
      this.earliestAccessTime,
      stored.lastAccessTime,
    );
  }

  /** {@link collectCookies} for a caller handing all of them over: they count as used. */
  private readCookies(url: string): StoredCookie[] {
    const cookies = this.collectCookies(url);
    const access = ++this.accessClock;
    const accessTime = Date.now();

    for (const stored of cookies) {
      stored.lastAccess = access;
      stored.lastAccessTime = accessTime;
    }
    // Lowered too when the clock has stepped back, so it stays a lower bound.
    if (cookies.length > 0) {
      this.earliestAccessTime = Math.min(this.earliestAccessTime, accessTime);
    }

    return cookies;
  }

  /**
   * The stored cookies {@link getCookiesFor} returns copies of, in header order, or only
   * those named `name`: the others are passed over before they are matched.
   */
  private collectCookies(url: string, name?: string): StoredCookie[] {
    // Nothing to match, so no URL parse or suffix lookups for a jar that holds nothing.
    if (this.cookieCount === 0) {
      return [];
    }

    let hostname: string;
    let pathname: string;

    let requestScheme: string;

    try {
      const parsed = parseURL(url);
      hostname = parsed.hostname;
      pathname = parsed.pathname;
      // RFC 6265 §5.4 — Secure cookies must not be sent on non-secure requests.
      requestScheme = parsed.protocol;
    } catch {
      return [];
    }

    if (!COOKIE_SCHEMES.has(requestScheme)) {
      return [];
    }

    // See `parseSetCookieHeader`: a host with a leading dot is no host's.
    if (hostname.startsWith('.')) {
      return [];
    }

    const now = Date.now();
    const result: StoredCookie[] = [];
    // The request host read once, not once per cookie: normalizing it runs IDNA and a URL
    // parse.
    const requestHost = this.prepareHost(hostname);
    // The host's own site, and the site of each name above it: a parent domain can live
    // above a nested private suffix, in a site of its own. Every name between the host
    // and its site has that same site, so only the names above it are resolved. An IP
    // literal has no parent names. The ordinary domain/host-only checks below still apply.
    const site = this.siteFor(hostname);
    const candidateBuckets = new Set<string>([site]);

    if (requestHost.canonicalIP === null) {
      for (const parent of namesAbove(site)) {
        candidateBuckets.add(this.siteFor(parent));
      }
    }

    for (const candidate of candidateBuckets) {
      const siteBucket = this.buckets.get(candidate);
      if (!siteBucket) {
        continue;
      }
      for (const [key, stored] of siteBucket) {
        const { cookie } = stored;

        // Removed, not only passed over, as Chromium removes one it comes across: nothing
        // else would, for as long as the site's bucket stays under its limit.
        if (this.isExpired(stored, now)) {
          this.deleteStored(siteBucket, key);
          continue;
        }

        if (name !== undefined && cookie.name !== name) {
          continue;
        }

        const isDomainMatch = cookie.hostOnly
          ? this.hostOnlyDomainMatches(requestHost, stored.preparedDomain)
          : this.domainMatches(requestHost, stored.preparedDomain);

        if (!isDomainMatch) {
          continue;
        }

        if (!this.pathMatches(pathname, cookie.path ?? '/')) {
          continue;
        }

        if (
          cookie.secure === true &&
          !this.isSecureRequest(requestScheme, hostname)
        ) {
          continue;
        }

        result.push(stored);
      }

      this.pruneEmptyBucket(candidate);
    }

    result.sort((a, b) => {
      const pathLengthDelta =
        (b.cookie.path ?? '/').length - (a.cookie.path ?? '/').length;

      if (pathLengthDelta !== 0) {
        return pathLengthDelta;
      }

      return byCreation(a, b);
    });

    return result;
  }

  /**
   * The cookies an overriding `getAllCookies` listed, by the storage key each names - its
   * name, domain, path and host-only flag, as it is stored - each read once into its own
   * enumerable fields (see {@link isListedAsStored}). A listed value that is not a cookie
   * names none, and neither does one whose name, domain or path cannot be read - an array
   * entry, a field or a `Proxy` trap that throws - so that cookie alone is left out and
   * the rest are saved. One that names a cookie but has another field that cannot be read,
   * or fields that cannot be listed, is kept as `null`, a copy that matches nothing, so
   * that cookie is left out too: both cookies it could be when its host-only flag is the
   * field that cannot be read.
   *
   * An array that iterates as arrays do is read entry by entry, each inside its own
   * guard. Any other listing, an array with an iterator of its own included, is read
   * through its iterator, which decides what it lists.
   */
  private listedCookies(
    cookies: Iterable<Cookie>,
  ): Map<string, (ListedCookie | null)[]> {
    const listed = new Map<string, (ListedCookie | null)[]>();
    const add = (read: () => unknown): void => {
      let cookie: Record<string, unknown>;
      try {
        const value = read();
        if (typeof value !== 'object' || value === null) {
          return;
        }

        cookie = value as Record<string, unknown>;
      } catch {
        return;
      }

      // Each field read once, inside its own guard: `undefined` for one that throws.
      const readField = (field: string): { value: unknown } | undefined => {
        try {
          return { value: cookie[field] };
        } catch {
          return undefined;
        }
      };

      // The identity first, enumerable or not, so a copy whose other fields cannot be
      // read or listed still names the cookie it is.
      const name = readField('name');
      const domain = readField('domain');
      const path = readField('path');
      if (
        typeof name?.value !== 'string' ||
        typeof domain?.value !== 'string' ||
        typeof path?.value !== 'string'
      ) {
        return;
      }

      const hostOnly = readField('hostOnly');
      const identity = new Map([
        ['name', name],
        ['domain', domain],
        ['path', path],
        ['hostOnly', hostOnly],
      ]);

      // `null` for a copy with a field that cannot be read, or fields that cannot be
      // listed: it matches nothing, so the cookie it names is left out.
      let copy: Map<string, unknown> | null = new Map();
      try {
        for (const field of Object.keys(cookie)) {
          const fieldRead = identity.has(field)
            ? identity.get(field)
            : readField(field);
          if (fieldRead === undefined) {
            copy = null;
            break;
          }

          copy.set(field, fieldRead.value);
        }
      } catch {
        copy = null;
      }

      // A host-only flag that cannot be read could name either cookie of that name,
      // domain and path, so the copy is held against both and neither is saved.
      const hostOnlyFlags =
        hostOnly === undefined ? [false, true] : [hostOnly.value === true];
      for (const isHostOnly of hostOnlyFlags) {
        const key = this.cookieKey(
          name.value,
          domain.value,
          path.value,
          isHostOnly,
        );
        const copies = listed.get(key);
        const listedCopy = hostOnly === undefined ? null : copy;
        if (copies === undefined) {
          listed.set(key, [listedCopy]);
        } else {
          copies.push(listedCopy);
        }
      }
    };

    if (!Array.isArray(cookies)) {
      for (const cookie of cookies) {
        add(() => cookie);
      }

      return listed;
    }

    // Read once, as `for-of` reads it: the iterator the array is listed through.
    const iterator: unknown = cookies[Symbol.iterator];

    if (isArrayIteratorOf(cookies, iterator)) {
      const entries: readonly unknown[] = cookies;
      // By index, not `for-of`: the iterator reads each entry outside any guard.
      // eslint-disable-next-line unicorn/no-for-loop
      for (let index = 0; index < entries.length; index++) {
        add(() => entries[index]);
      }
    } else {
      // Its own iterator, the one read above, decides what it lists.
      const iterable: Iterable<unknown> = {
        [Symbol.iterator]: () =>
          Reflect.apply(iterator as () => Iterator<unknown>, cookies, []),
      };

      for (const cookie of iterable) {
        add(() => cookie);
      }
    }

    return listed;
  }

  /**
   * A cookie's identity (RFC 6265bis: name, domain, host-only flag and path) as one
   * unambiguous key. Encoded as a JSON array rather than joined: a name may contain `@`
   * and `/` and a path `@`, so `a@x.example.com/` with path `/` and `a` on
   * `x.example.com` with path `/@...` must not become the same key, or one site's cookie
   * could replace another's. The host-only flag is part of it, as browsers keep it: a
   * `Domain=example.com` cookie from `evil.example.com` and `example.com`'s own host-only
   * one of the same name are two cookies - one shared, not the other replacing or
   * deleting the parent's session.
   */
  private cookieKey(
    name: string,
    domain: string,
    path: string,
    isHostOnly: boolean,
  ): string {
    return JSON.stringify([name, domain, path, isHostOnly]);
  }

  /**
   * Canonical form for stored cookie domains: no leading dot, ASCII/IDNA DNS names;
   * canonical IP literals. RFC 6265 treats a leading dot as ignored, and persisted jars
   * from browser-oriented implementations commonly retain it.
   *
   * One trailing dot is kept, as the URL parser keeps it in a request host: RFC 6265bis
   * §5.1.2 canonicalizes a host without removing it and §5.1.3 domain-matches strings as
   * they are, so `example.com.` is a different host from `example.com`, as browsers treat
   * it. A second trailing dot names no host and is refused.
   *
   * Answered from {@link normalizedDomains} for a name normalized lately: storing one
   * `Set-Cookie` with a `Domain` normalizes its domain and the request host several times
   * over - its own checks, then `setCookie`'s - and the IDNA mapping is most of its cost.
   */
  private normalizeStoredDomain(domain: string): string {
    // A longer name than any domain is normalized and not kept, so a caller's long string
    // is let go as soon as it is answered.
    return getOrCompute(
      this.normalizedDomains,
      domain,
      MAX_NORMALIZED_DOMAINS,
      (name) => this.normalizeDomainText(name),
      (name) => name.length <= MAX_NORMALIZED_DOMAIN_LENGTH,
    );
  }

  /** {@link normalizeStoredDomain}'s answer, worked out. */
  private normalizeDomainText(domain: string): string {
    // Only a leading dot actually written is dropped (RFC 6265 ignores it); one that a
    // full stop such as U+3002 maps to is left, so the check below refuses it.
    const raw = toAsciiDots(domain.startsWith('.') ? domain.slice(1) : domain);

    // A name far past any domain's length is refused before IDNA reads it, as domain-utils
    // refuses one: a caller's 5 MB `domain` would otherwise take seconds to map.
    if (isHostTooLongToNormalize(raw)) {
      return '';
    }

    const ip = this.tryCanonicalIPLiteral(raw);

    if (ip !== null) {
      return ip;
    }

    // Keep malformed whitespace and repeated trailing dots invalid rather than
    // letting the general domain helper trim them into a different scope.
    if (hasWhitespaceEdge(raw) || raw.endsWith('..')) {
      return '';
    }

    // URL hosts allow underscores and hyphens that strict DNS validation rejects.
    // Keep IDNA safety checks and length limits without silently discarding their cookies.
    try {
      const ascii = toASCII(
        // Neither lowercased nor NFC-normalized first: TR46 maps case and then
        // normalizes, as the URL parser does - `toLowerCase` makes a word-final `Σ` the
        // final sigma `ς`, another domain (see `normalizeHostText` in domain-utils).
        raw,
        HOST_TO_ASCII_OPTIONS,
      );

      // A dot mapping exposed at either end: a second trailing one (`example.com.` and a
      // soft hyphen, then `.`) names no host, and a leading one (a soft hyphen, then
      // `.example.com`) is refused on purpose, as domain-utils refuses it: an empty first
      // label is no host, and only a dot actually written is the leading dot RFC 6265
      // ignores. One trailing dot exposed this way is kept, as the URL parser keeps it.
      if (ascii?.startsWith('.') || ascii?.endsWith('..')) {
        return '';
      }

      // IDNA alone permits URL delimiters in non-strict mode. Reject anything
      // that URL parsing would interpret as credentials, a port, a path, or an escape.
      // That parse also refuses an IPv4 address with a trailing dot (`127.0.0.1.`): the
      // URL parser reads it as the address, so no request host is ever that string.
      return ascii &&
        checkDNSLength(ascii) &&
        parseURL(`http://${ascii}/`).hostname === ascii
        ? ascii
        : '';
    } catch {
      return '';
    }
  }

  private parseCookieString(header: string): ParsedCookie | null {
    // A control character other than a tab anywhere ignores the whole line (RFC 6265bis).
    // eslint-disable-next-line no-control-regex -- control characters are what is refused
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(header)) {
      return null;
    }

    // Trimmed of spaces and tabs only, as RFC 6265bis trims. `trim()` would also take
    // U+00A0 - the last byte of a UTF-8 `à` or `Р` once Node and Bun read the header as
    // latin1 - and send the value back cut in the middle of a character.
    const parts = header.split(';').map(trimSpacesAndTabs);
    const nameValuePart = parts[0] ?? '';
    const eqIndex = nameValuePart.indexOf('=');

    // No `=` is a nameless cookie, its whole text the value (RFC 6265bis), as browsers
    // store it and send it back as `Cookie: foo`.
    const name =
      eqIndex === -1 ? '' : trimSpacesAndTabs(nameValuePart.slice(0, eqIndex));
    const value = trimSpacesAndTabs(
      eqIndex === -1 ? nameValuePart : nameValuePart.slice(eqIndex + 1),
    );

    if (name === '' && value === '') {
      return null;
    }

    const cookie: ParsedCookie = { name, value };

    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      const eqIdx = part.indexOf('=');
      // Matched in ASCII case only, as RFC 6265bis compares attribute names.
      const attrName = asciiLowercase(
        trimSpacesAndTabs(eqIdx === -1 ? part : part.slice(0, eqIdx)),
      );

      // A bare attribute (`; Path`) has an empty value, as RFC 6265bis §5.6 reads it -
      // the same as `; Path=`. Skipped, it would leave an earlier `Path=/` in force,
      // which would let `__Host-id=1; Secure; Path=/; Path` past the prefix rule.
      const attrValue =
        eqIdx === -1 ? '' : trimSpacesAndTabs(part.slice(eqIdx + 1));

      // An attribute whose value is over 1024 octets is ignored, as RFC 6265bis §5.6
      // ignores it before reading its name - a flag's too, so `HttpOnly=<1025 octets>`
      // sets no `HttpOnly`. Counted in characters: the header arrives read as latin1,
      // one character per octet on the wire, and encoding it as UTF-8 would count each
      // byte above 0x7F twice.
      if (attrValue.length > 1024) {
        continue;
      }

      // Flag attributes are matched by name; RFC 6265bis ignores any other value.
      if (attrName === 'secure') {
        cookie.secure = true;
      } else if (attrName === 'httponly') {
        cookie.httpOnly = true;
      } else {
        switch (attrName) {
          case 'domain': {
            // The last one wins, an empty one included: `Domain=example.com; Domain=` is
            // host-only, as Chrome and Firefox store it. RFC 6265bis §5.6.3 would ignore
            // the empty one and keep the cookie on every subdomain; the narrower reading
            // is kept on purpose.
            // One leading dot dropped, as RFC 6265 §5.2.3 drops it; a second is kept, so
            // `Domain=..example.com` names no host and its cookie is ignored (see
            // `storeParsed`), as browsers ignore it, rather than becoming `example.com`.
            cookie.domain = attrValue.startsWith('.')
              ? attrValue.slice(1)
              : attrValue;
            break;
          }
          case 'path': {
            // The last Path attribute wins. An invalid value resets any earlier
            // path so storeParsed applies the request's default (RFC 6265 §5.2.4).
            if (attrValue.startsWith('/')) {
              cookie.path = attrValue;
            } else {
              delete cookie.path;
            }
            break;
          }
          case 'expires': {
            const date = parseCookieDate(attrValue);
            if (date) {
              // Capped where it is stored (see `cookieLifetime`), as every cookie is.
              cookie.expires = date;
            }
            break;
          }
          case 'max-age': {
            // RFC 6265 §5.2.2 — an optional `-` then digits, and nothing else; otherwise
            // the attribute is ignored: `Max-Age=60abc` and `Max-Age=1e9` are ignored, not
            // read by their leading digits. Bounded here only so it is a
            // finite number: a run of digits too long for one reads as `Infinity`, which
            // `setCookie` refuses. The lifetime cap itself is `cookieLifetime`'s.
            if (MAX_AGE_PATTERN.test(attrValue)) {
              cookie.maxAge = Math.min(
                parseInt(attrValue, 10),
                Number.MAX_SAFE_INTEGER,
              );
            }
            break;
          }
          case 'samesite': {
            const lower = asciiLowercase(attrValue);
            if (lower === 'strict') {
              cookie.sameSite = 'Strict';
            } else if (lower === 'lax') {
              cookie.sameSite = 'Lax';
            } else if (lower === 'none') {
              cookie.sameSite = 'None';
            } else {
              // The last `SameSite` wins, an unrecognized one included: it is the
              // default enforcement (RFC 6265bis §5.6.7), not the earlier value.
              delete cookie.sameSite;
            }
            break;
          }
        }
      }
    }

    return cookie;
  }

  /**
   * Holds `site`, then the jar, to their limits after a store. See {@link CookieJar}.
   */
  private enforceLimits(site: string): void {
    this.enforceSiteLimit(site);
    this.enforceJarLimit();
  }

  /** Holds `site` to its limit. */
  private enforceSiteLimit(site: string): void {
    if ((this.buckets.get(site)?.size ?? 0) > MAX_COOKIES_PER_SITE) {
      this.evict([site], MAX_COOKIES_PER_SITE, COOKIES_PER_SITE_AFTER_EVICTION);
    }
  }

  /** Holds the jar to its limit, sparing what was used in the last 30 days. */
  private enforceJarLimit(): void {
    if (
      this.cookieCount > MAX_COOKIES_IN_JAR &&
      this.earliestAccessTime < Date.now() - SAFE_FROM_JAR_LIMIT_MS
    ) {
      this.evict(
        Array.from(this.buckets.keys()),
        MAX_COOKIES_IN_JAR,
        COOKIES_IN_JAR_AFTER_EVICTION,
        SAFE_FROM_JAR_LIMIT_MS,
      );

      this.earliestAccessTime = Infinity;

      for (const bucket of this.buckets.values()) {
        for (const { lastAccessTime } of bucket.values()) {
          this.earliestAccessTime = Math.min(
            this.earliestAccessTime,
            lastAccessTime,
          );
        }
      }
    }
  }

  /**
   * Removes the expired cookies of `sites`, then, if more than `limit` remain, the least
   * recently used down to `target`: non-`Secure` first, then `Secure`. With `safeFor`,
   * only cookies not used in that many milliseconds go, so `target` may not be
   * reached.
   */
  private evict(
    sites: string[],
    limit: number,
    target: number,
    safeFor?: number,
  ): void {
    const now = Date.now();
    const live: Array<{ site: string; key: string; stored: StoredCookie }> = [];

    for (const site of sites) {
      const bucket = this.buckets.get(site);

      for (const [key, stored] of bucket ?? []) {
        if (this.isExpired(stored, now)) {
          this.deleteStored(bucket, key);
        } else {
          live.push({ site, key, stored });
        }
      }
    }

    if (live.length > limit) {
      const isSecure = (entry: { stored: StoredCookie }): boolean =>
        entry.stored.cookie.secure === true;
      const safeSince = safeFor === undefined ? Infinity : now - safeFor;
      const oldestFirst = live
        .filter((entry) => entry.stored.lastAccessTime < safeSince)
        .sort((a, b) => byLeastRecentlyUsed(a.stored, b.stored));
      const candidates = [
        ...oldestFirst.filter((entry) => !isSecure(entry)),
        ...oldestFirst.filter(isSecure),
      ];

      for (const { site, key } of candidates.slice(0, live.length - target)) {
        this.deleteStored(this.buckets.get(site), key);
      }
    }

    for (const site of sites) {
      this.pruneEmptyBucket(site);
    }
  }

  private deleteStored(
    bucket: Map<string, StoredCookie> | undefined,
    key: string,
  ): void {
    if (bucket?.delete(key) === true) {
      this.cookieCount--;
    }
  }

  private pruneEmptyBucket(site: string): void {
    if (this.buckets.get(site)?.size === 0) {
      this.deleteBucket(site);
    }
  }

  /** Deletes `site`'s bucket, and its key from `bucketKeysUnder`. */
  private deleteBucket(site: string): void {
    if (!this.buckets.delete(site)) {
      return;
    }

    for (const parent of namesAbove(site)) {
      const keys = this.bucketKeysUnder.get(parent);

      // The name's entry goes with its last key, so the index holds no name without a
      // bucket under it.
      if (keys?.delete(site) === true && keys.size === 0) {
        this.bucketKeysUnder.delete(parent);
      }
    }
  }

  /** Deletes every bucket, and with them every entry of `bucketKeysUnder`. */
  private clearBuckets(): void {
    this.buckets.clear();
    this.bucketKeysUnder.clear();
  }

  private deleteCookieByIdentity(
    name: string,
    domain: string,
    path: string,
    isHostOnly: boolean,
  ): void {
    domain = this.normalizeStoredDomain(domain);
    const site = this.siteFor(domain);
    this.deleteStored(
      this.buckets.get(site),
      this.cookieKey(name, domain, path, isHostOnly),
    );
    this.pruneEmptyBucket(site);
  }

  /**
   * RFC 6265 §5.1.4 — default-path from the path portion of the request-uri.
   * E.g. `/admin/settings` → `/admin`; `/admin` or `/` → `/`.
   */
  private defaultCookiePathFromPathname(pathname: string): string {
    if (pathname === '' || pathname.charCodeAt(0) !== 47 /* / */) {
      return '/';
    }

    const lastSlash = pathname.lastIndexOf('/');

    return lastSlash === 0 ? '/' : pathname.slice(0, lastSlash);
  }

  /** The bucket key for `hostname`: its site, the registrable domain under this jar's
   *  suffix rules (see {@link PublicSuffixResolver.registrableDomainFor}).
   *  Falls back to hostname for IPs and local hostnames like localhost.
   *  A trailing dot is kept on the site (`www.example.com.` is under `example.com.`), so
   *  a trailing-dot host's cookies are a domain of their own, as they are on the send
   *  path, and `clear()` by `domain` reaches one form and not the other. */
  private siteFor(hostname: string): string {
    const ip = this.tryCanonicalIPLiteral(hostname);

    if (ip !== null) {
      return ip;
    }

    const domain = this.publicSuffixes.registrableDomainFor(hostname);

    return hostname.endsWith('.') && domain !== '' && !domain.endsWith('.')
      ? `${domain}.`
      : domain;
  }

  /** Whether `hostname` is a suffix this jar's `publicSuffixes.remove` opts out (see
   *  {@link PublicSuffixResolver.isRemovedSuffix}). Never an IP literal. */
  private isRemovedSuffix(hostname: string): boolean {
    return (
      this.tryCanonicalIPLiteral(hostname) === null &&
      this.publicSuffixes.isRemovedSuffix(hostname)
    );
  }

  private getOrCreateBucket(site: string): Map<string, StoredCookie> {
    let bucket = this.buckets.get(site);

    if (!bucket) {
      bucket = new Map();
      this.buckets.set(site, bucket);

      // Under each name the key ends in after a dot: `site.endsWith(`.${name}`)` holds
      // for exactly the names the key is filed under here.
      for (const parent of namesAbove(site)) {
        let keys = this.bucketKeysUnder.get(parent);

        if (!keys) {
          keys = new Set();
          this.bucketKeysUnder.set(parent, keys);
        }

        keys.add(site);
      }
    }

    return bucket;
  }

  private storeParsed(parsed: ParsedCookie, url: string): void {
    if (
      parsed.name.length + parsed.value.length >
      MAX_COOKIE_NAME_VALUE_BYTES
    ) {
      return;
    }

    let address: URL;

    try {
      address = parseURL(url);
    } catch {
      return;
    }

    if (!COOKIE_SCHEMES.has(address.protocol)) {
      return;
    }

    const requestHostname = address.hostname;

    // A URL with no host (`file:///x`) has no one to set a cookie for. Nor does one whose
    // host starts with a dot (`https://.example.com/`, which the URL parser accepts):
    // the dot a `Domain=` may carry is dropped from a cookie's domain, so that host would
    // otherwise store and be sent `example.com`'s own host-only cookies, while it names no
    // host DNS resolves.
    if (requestHostname === '' || requestHostname.startsWith('.')) {
      return;
    }

    const isSecureRequest = this.isSecureRequest(
      address.protocol,
      requestHostname,
    );

    // RFC 6265bis §5.7: a Secure cookie is only accepted from a secure request. The send
    // path already withholds Secure cookies from any other, but a cookie *stored* from a
    // plain `http:` response could still replace the `https:` session under the same key -
    // cookie forcing - and the replacement would then go out over `https:` as the
    // real one. Refusing it here keeps a plain-text hop from writing into the secure
    // half of the jar at all.
    if (parsed.secure && !isSecureRequest) {
      return;
    }

    // RFC 6265bis §5.7: a cookie with `SameSite=None` and no `Secure` is not stored at
    // all, as browsers refuse it whole.
    if (parsed.sameSite === 'None' && parsed.secure !== true) {
      return;
    }

    let domain: string;

    // Set when `Domain=` names a public suffix that is also the request host. RFC 6265bis
    // §5.5 keeps that cookie but strips its reach: it becomes host-only, as though no
    // `Domain=` had been sent. Tracked separately from `parsed.domain` because the
    // attribute *was* sent - the flag below cannot be derived from its absence.
    let isPublicSuffixHostOnly = false;
    // Set when the request host is an IP address, which a `Domain=` can only name exactly:
    // the cookie is host-only, as Chrome and Firefox keep it, so it is the same cookie as
    // one the address sets with no `Domain=` - one replaces or deletes the other.
    let isIPHostOnly = false;
    // The `Domain`'s scope as the checks below settle it, handed to `storeCookie`.
    let known: KnownDomainScope | undefined;

    if (parsed.domain) {
      // An IP address may name only itself, written as the URL writes its host - an IPv6
      // one in brackets - as Chrome and Firefox read `Domain=`: `Domain=::1` or
      // `Domain=127.1` from `http://[::1]/` or `http://127.0.0.1/` is refused.
      if (this.tryCanonicalIPLiteral(requestHostname) !== null) {
        if (asciiLowercase(parsed.domain) !== requestHostname) {
          return;
        }

        isIPHostOnly = true;
      }

      // A dot the parser left: `Domain=..example.com`, which no host domain-matches. And
      // a non-ASCII one, which RFC 6265bis §5.6.3 ignores: header bytes arrive read as
      // latin1, so `Domain=m\xFCnchen.de` reads as `münchen.de` and IDNA would make it
      // the registrable `xn--mnchen-3ya.de`. A server sends the `xn--` form.
      if (
        parsed.domain.startsWith('.') ||
        /[\u0080-\uffff]/.test(parsed.domain)
      ) {
        return;
      }

      // RFC 6265 §5.2.3 / §5.1.3: ignore a leading dot and match domains
      // case-insensitively. URL.host is lowercased but Domain= is not.
      const normalizedDomain = this.normalizeStoredDomain(parsed.domain);

      if (!normalizedDomain) {
        return;
      }

      // A public suffix - `co.uk`, `github.io`, `localhost` - may not be spanned, but
      // naming your own host is not spanning anything. RFC 6265bis §5.5 refuses the
      // attribute only when it differs from the request host, and keeps the cookie
      // host-only when it matches: a server on `http://localhost/` setting a cookie for
      // itself with `Domain=localhost` is ordinary in local development. What is refused
      // is `Domain=localhost` from `https://evil.localhost/`, a *different* host claiming
      // the shared name, exactly as `Domain=github.io` from `evil.github.io` is.
      if (this.isPublicSuffix(normalizedDomain)) {
        if (normalizedDomain !== this.normalizeStoredDomain(requestHostname)) {
          return;
        }

        isPublicSuffixHostOnly = true;
      }

      // Reject cross-domain — server can only set cookies for its own domain
      if (!this.domainMatches(requestHostname, normalizedDomain)) {
        return;
      }

      // Within the request host's own site, as browsers require: a nested private
      // suffix must not grant a tenant scope over its parent, and a suffix still listed
      // beneath a removed one keeps its tenants off the removed name (`Domain=uk` from
      // `x.co.uk`, with `uk` removed and `co.uk` listed).
      const site = this.siteFor(normalizedDomain);

      if (this.siteFor(requestHostname) !== site) {
        return;
      }

      domain = normalizedDomain;
      // A public suffix or an IP address is the whole of `isHostOnlyDomain`, and each
      // was settled above for this domain.
      known = {
        site,
        isHostOnlyDomain: isPublicSuffixHostOnly || isIPHostOnly,
      };
    } else {
      domain = requestHostname;
    }

    // The parser keeps only a `/...` path; otherwise §5.1.4's default-path.
    const path =
      parsed.path ?? this.defaultCookiePathFromPathname(address.pathname);

    // Prefix validation reads the `Path` attribute as sent: `__Host-` needs an explicit
    // `Path=/`, as RFC 6265bis §5.7 and browsers require - an omitted one that would
    // resolve to `/` from a root request does not count.
    if (!this.hasValidNamePrefix(parsed, isIPHostOnly)) {
      return;
    }

    // A nameless cookie posing as a prefixed one - `__Host-x; Max-Age=0` - is ignored
    // whole (RFC 6265bis §5.7), before the deletions below: otherwise it would delete the
    // jar's nameless cookie, which `setCookie` would never let it replace.
    if (parsed.name === '' && cookieNamePrefix(parsed.value) !== null) {
      return;
    }

    // RFC 6265bis §5.7 "Leave Secure Cookies Alone": a non-Secure cookie from a
    // non-secure request cannot replace, shadow or evict a stored Secure cookie of the
    // same name whose scope covers it, while one is stored. Checked before the
    // expiry-driven deletions below on purpose - `Max-Age=0` over `http:` is otherwise a
    // one-line eviction of the `https:` session, and a fresh one planted beside it would
    // then be the only `session` cookie left to send.
    //
    // Matched by the name a server reads in the `Cookie` header as well as the name
    // stored: a nameless cookie is sent as its value alone, so `=sid=evil` arrives as
    // `sid=evil` beside a Secure `sid`, and `sid=evil` beside a Secure nameless
    // `=sid=good`. A deletion is matched by the name stored alone: it removes only the
    // cookie of that name, which shadows nothing once gone.
    const isDeletion =
      (parsed.maxAge !== undefined && parsed.maxAge <= 0) ||
      (parsed.expires !== undefined &&
        parsed.expires.getTime() <= Date.now() &&
        parsed.maxAge === undefined);
    if (
      !isSecureRequest &&
      this.wouldShadowSecureCookie(
        parsed.name,
        isDeletion ? undefined : cookieWireName(parsed.name, parsed.value),
        domain,
        path,
      )
    ) {
      return;
    }

    // Align with `if (parsed.domain)` above: empty `Domain=` / `Domain=.` parses to
    // `''` and must be host-only like a missing Domain attribute. A `Domain=` naming a
    // public suffix that is the request host is host-only too, per RFC 6265bis §5.5:
    // the cookie is kept, but only for the host that set it.
    // So is one whose `Domain=` names the IP address it came from.
    const isHostOnly = !parsed.domain || isPublicSuffixHostOnly || isIPHostOnly;

    // Deleted here rather than through `setCookie`: an expired cookie is never stored, so
    // its value need not be one `setCookie` would store - `sid=日本; Max-Age=0` deletes
    // `sid`, as a browser deletes it.
    // Max-Age=0 or negative → delete the cookie
    if (parsed.maxAge !== undefined && parsed.maxAge <= 0) {
      this.deleteCookieByIdentity(parsed.name, domain, path, isHostOnly);
      return;
    }

    // Expires in the past (or now) with no Max-Age: discard / remove — same effect as
    // Max-Age=0 for cookie identity. If Max-Age is present and positive, it overrides
    // Expires per RFC 6265 and the cookie may still be valid.
    if (
      parsed.expires !== undefined &&
      parsed.expires.getTime() <= Date.now() &&
      parsed.maxAge === undefined
    ) {
      this.deleteCookieByIdentity(parsed.name, domain, path, isHostOnly);
      return;
    }

    // No `createdAt`: stored now, so created no earlier than any cookie before it (see
    // `lastCreationTime`).
    const cookie: CookieInput = {
      name: parsed.name,
      value: parsed.value,
      domain,
      hostOnly: isHostOnly,
      path,
    };

    if (parsed.expires) {
      cookie.expires = parsed.expires;
    }

    if (parsed.maxAge !== undefined) {
      cookie.maxAge = parsed.maxAge;
    }

    if (parsed.secure) {
      cookie.secure = true;
    }

    if (parsed.httpOnly) {
      cookie.httpOnly = true;
    }

    if (parsed.sameSite) {
      cookie.sameSite = parsed.sameSite;
    }

    // A subclass that overrides `setCookie` - to refuse some cookies, say - is asked, so
    // a response stores what it admits.
    const setCookie = this.overrideOf('setCookie');

    if (setCookie === CLASS_METHOD) {
      this.storeCookie(cookie, known);
    } else {
      Reflect.apply(setCookie, this, [cookie]);
    }
  }

  /**
   * This jar's `name` when it is not the one the class was defined with - a subclass's
   * override, a function set on the instance, or one installed on `CookieJar.prototype` -
   * or `CLASS_METHOD` when it is. A sentinel rather than `undefined`, so a `name` set to
   * `undefined` on the jar is no override that reads as the class's own: calling it
   * throws, as calling the method would. The jar's own paths then call it on the jar, as they would
   * any caller's method, rather than the private one it would have reached. Read once, so
   * the function called is the one compared: a getter that answers differently each time
   * cannot pass as the class's own and then be called as another.
   */
  private overrideOf<
    Name extends 'getAllCookies' | 'getCookiesFor' | 'setCookie',
  >(name: Name): this[Name] | typeof CLASS_METHOD {
    const method = this[name];
    return method === DEFINED_METHODS[name] ? CLASS_METHOD : method;
  }

  /**
   * Whether a request counts as secure for cookie purposes, as browsers count one: over
   * `https:` or `wss:`, or over `http:` or `ws:` to a loopback host - `localhost`, a name
   * under `.localhost`, `127.0.0.0/8` or `[::1]` - which Chrome and Firefox treat as a
   * secure origin, so a local dev server's `Secure` cookie is kept and sent - unless the
   * jar was built with `allowSecureOnLocal: false`. The same answer on the store and the
   * send path, so the two never disagree about a cookie.
   * `hostname` is a parsed URL's: lowercased, an IPv4 address canonical and an IPv6 one
   * bracketed.
   */
  private isSecureRequest(protocol: string, hostname: string): boolean {
    if (protocol === 'https:' || protocol === 'wss:') {
      return true;
    }

    return (
      this.allowSecureOnLocal &&
      (protocol === 'http:' || protocol === 'ws:') &&
      isLoopbackHost(hostname)
    );
  }

  /**
   * Whether a cookie for `domain` is kept for that host alone: a public suffix or an IP
   * address.
   */
  private isHostOnlyDomain(domain: string): boolean {
    return (
      this.isPublicSuffix(domain) || this.tryCanonicalIPLiteral(domain) !== null
    );
  }

  /**
   * Cookie name prefixes (see `cookieNamePrefix`), matched case-insensitively as browsers
   * do.
   *
   * `__Secure-` requires the `Secure` attribute. `__Host-` requires `Secure`, no
   * non-empty `Domain` attribute (so the cookie is host-only; an empty `Domain=` reads as
   * absent) - or one naming the IP address the cookie came from, which keeps it host-only
   * too (`isIPHostOnly`), as Chrome and Firefox take it - and `Path=/`. `__Http-`
   * requires `Secure` and `HttpOnly`, and `__Host-Http-` the `__Host-` rules and
   * `HttpOnly`. A cookie that claims a prefix without meeting its conditions is refused
   * outright rather than stored with the guarantees the prefix promises to a server
   * reading it back. The secure-scheme half of every prefix is enforced by the `Secure`
   * check in `storeParsed`; the attribute half is checked on `setCookie` as well, since
   * it needs no URL.
   */
  private hasValidNamePrefix(
    parsed: ParsedCookie,
    isIPHostOnly = false,
  ): boolean {
    const prefix = cookieNamePrefix(parsed.name);

    if (prefix === null) {
      return true;
    }

    if (
      parsed.secure !== true ||
      ((prefix === '__http-' || prefix === '__host-http-') &&
        parsed.httpOnly !== true)
    ) {
      return false;
    }

    return (
      (prefix !== '__host-' && prefix !== '__host-http-') ||
      ((!parsed.domain || isIPHostOnly) && parsed.path === '/')
    );
  }

  /**
   * Whether the jar already holds a Secure cookie named `name` - or, where `wireName` is
   * given, read by a server as that name (see `cookieWireName`), a check past browsers'
   * own - whose scope covers a new cookie stored for `domain` / `path` - RFC 6265bis §5.7
   * step 21, as browsers apply it:
   * the stored cookie's domain domain-matches the new cookie's domain *or vice versa*, and
   * the new cookie's path path-matches the stored one's. A wider path is stored: a `/`
   * cookie beside a Secure `/admin` one is sent after it. The domains match either way,
   * without regard to `hostOnly`: a host-only Secure cookie on `app.example.com` is
   * shadowed by a `Domain=example.com` cookie planted from `http://example.com`, which the
   * send path would deliver beside it, so the wider plant is refused as the narrower is.
   */
  private wouldShadowSecureCookie(
    name: string,
    wireName: string | undefined,
    domain: string,
    path: string,
  ): boolean {
    const now = Date.now();
    // Read once, not once per stored cookie in each direction: normalizing it runs IDNA
    // and a URL parse.
    const preparedDomain = this.prepareHost(domain);
    const normalizedDomain = this.normalizedPreparedHost(preparedDomain);
    // Matching scopes can cross bucket boundaries at nested public suffixes,
    // in either direction (a wider insecure cookie can shadow a narrow secure one).
    // A bucket's key is a suffix of every domain stored in it, so a stored domain on
    // either side of `domain` sits in a bucket whose key is on one side of it too, and
    // the other buckets hold nothing to check.
    // Each is reached by its key, with no scan of the jar: the domain's own name and
    // each parent name it ends in are looked up, and the keys under it are read from
    // `bucketKeysUnder`.
    if (
      this.holdsSecureCookieOver(
        normalizedDomain,
        name,
        wireName,
        preparedDomain,
        path,
        now,
      )
    ) {
      return true;
    }

    // An IP address is a site of its own, with no name above or below it a bucket can be.
    if (preparedDomain.canonicalIP !== null) {
      return false;
    }

    for (const site of namesAbove(normalizedDomain)) {
      if (
        this.holdsSecureCookieOver(
          site,
          name,
          wireName,
          preparedDomain,
          path,
          now,
        )
      ) {
        return true;
      }
    }

    for (const site of this.bucketKeysUnder.get(normalizedDomain) ?? []) {
      if (
        this.holdsSecureCookieOver(
          site,
          name,
          wireName,
          preparedDomain,
          path,
          now,
        )
      ) {
        return true;
      }
    }

    return false;
  }

  /**
   * Whether `site`'s bucket holds a live Secure cookie named `name`, or read as `wireName`,
   * whose domain matches
   * `preparedDomain` in either direction and whose path `path` path-matches. See
   * {@link wouldShadowSecureCookie}.
   */
  private holdsSecureCookieOver(
    site: string,
    name: string,
    wireName: string | undefined,
    preparedDomain: PreparedHost,
    path: string,
    now: number,
  ): boolean {
    for (const stored of this.buckets.get(site)?.values() ?? []) {
      const { cookie } = stored;

      if (
        cookie.secure !== true ||
        (cookie.name !== name &&
          (wireName === undefined ||
            cookieWireName(cookie.name, cookie.value) !== wireName)) ||
        this.isExpired(stored, now)
      ) {
        continue;
      }

      const storedPath = cookie.path ?? '/';
      const isDomainMatch =
        this.domainMatches(preparedDomain, stored.preparedDomain) ||
        this.domainMatches(stored.preparedDomain, preparedDomain);

      if (isDomainMatch && this.pathMatches(path, storedPath)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Returns a canonical lowercase IP literal for bucketing and matching, or null if
   * `host` is not syntactically a valid IPv4 or IPv6 host string (bracketed or not).
   *
   * Uses the URL parser for IPv6 literals so validation does not depend on tldts
   * `isIp`, which is unreliable for bracketed IPv6 and false for unbracketed `::1`
   * in some releases (see tldts#2288).
   */
  private tryCanonicalIPLiteral(host: string): string | null {
    if (!host) {
      return null;
    }

    // Only hex digits, colons and dots between the brackets (see `isIPv6`): text that
    // closes the bracket itself (`::1]/x@[::2`) or holds a tab the URL parser deletes
    // (`[::\t1]`) would otherwise parse as another address once spliced into a URL.
    if (isIPv6(host)) {
      return canonicalizeBracketedIPv6Content(this.unbracketHost(host)) || null;
    }

    // Dotted decimal already in the form the URL parser writes it back in: `isIPv4`
    // refuses a leading-zero octet, which the parser reads as octal.
    return isIPv4(host) ? host : null;
  }

  private unbracketHost(host: string): string {
    if (host.length >= 2 && host[0] === '[' && host[host.length - 1] === ']') {
      return host.slice(1, -1);
    }
    return host;
  }

  /**
   * Returns true if the domain is a recognized public suffix, and so may only be the
   * `Domain=` of a cookie the request host itself sets - `storeParsed` refuses it from any
   * other host and keeps it host-only when it matches, per RFC 6265bis §5.5.
   *
   * Covers both sections of the Public Suffix List: the ICANN one (`com`, `co.uk`) and
   * the private one (`github.io`, `herokuapp.com`, `s3.amazonaws.com`). The private
   * section is the half that stops one tenant of a shared platform from setting a cookie
   * every other tenant on it would send - browsers honour it for exactly that reason.
   * A jar constructed with `publicSuffixes` overrides answers under those.
   *
   * IP literals are never public suffixes - they are compared whole and have no suffix
   * structure. Bare single-label hostnames (`localhost`, `myapp`) are, so a sibling cannot
   * claim the shared name; see {@link PublicSuffixResolver.isPublicSuffix}.
   */
  private isPublicSuffix(domain: string): boolean {
    if (this.tryCanonicalIPLiteral(domain) !== null) {
      return false;
    }

    return this.publicSuffixes.isPublicSuffix(domain);
  }

  /**
   * Whether the cookie's name and value can be written as one `name=value` pair of a
   * `Cookie` header. See {@link setCookie}.
   */
  private hasWritableNameAndValue(cookie: CookieInput): boolean {
    const { name, value } = cookie;

    if (typeof name !== 'string' || typeof value !== 'string') {
      return false;
    }

    // The limit a `Set-Cookie` is held to (see `storeParsed`): past it, every request to
    // the cookie's host would carry a `Cookie` header servers refuse.
    if (name.length + value.length > MAX_COOKIE_NAME_VALUE_BYTES) {
      return false;
    }

    // A name holds no `=` (its own delimiter). It may be empty - a nameless
    // cookie, sent as its value alone (RFC 6265bis) - when the value is not: and then the
    // value does not pose as a prefixed cookie (see `cookieNamePrefix`), which RFC 6265bis
    // refuses.
    // It may hold an `=`, though a server reads `=a=b` back as `a=b`, as browsers keep it.
    if (name === '') {
      return (
        value !== '' &&
        cookieNamePrefix(value) === null &&
        isWritableCookieValue(value)
      );
    }

    // Spaces and tabs inside a name are kept, as RFC 6265bis keeps them (browsers keep a
    // space; Chrome refuses a tab, Firefox keeps it); at the edges of a name or a value
    // they would be trimmed off what a server reads back.
    return isWritableCookieName(name) && isWritableCookieValue(value);
  }

  /** Copies `key` from `from` to `to` only when it is present. */
  private copyIfPresent<K extends keyof Cookie>(
    from: Partial<Pick<Cookie, K>>,
    to: Partial<Pick<Cookie, K>>,
    key: K,
  ): void {
    const value = from[key];

    if (value !== undefined) {
      to[key] = value;
    }
  }

  private isExpired(stored: StoredCookie, now: number): boolean {
    return now >= stored.expiresAt;
  }

  /**
   * A host to match many cookie domains against, its IP literal and normalized form read
   * once (the normalized form only when first asked for).
   */
  private prepareHost(host: string): PreparedHost {
    return { host, canonicalIP: this.tryCanonicalIPLiteral(host) };
  }

  private normalizedPreparedHost(prepared: PreparedHost): string {
    prepared.normalized ??= this.normalizeStoredDomain(prepared.host);
    return prepared.normalized;
  }

  private domainMatches(
    requestHostInput: string | PreparedHost,
    cookieDomainInput: string | PreparedHost,
  ): boolean {
    const cookieDomain =
      typeof cookieDomainInput === 'string'
        ? this.prepareHost(cookieDomainInput)
        : cookieDomainInput;

    // An empty domain names no host, so it matches none.
    if (!cookieDomain.host) {
      return false;
    }

    const requestHost =
      typeof requestHostInput === 'string'
        ? this.prepareHost(requestHostInput)
        : requestHostInput;
    const canonicalRequestHost = requestHost.canonicalIP;
    const canonicalCookieDomain = cookieDomain.canonicalIP;

    if (canonicalRequestHost !== null && canonicalCookieDomain !== null) {
      return canonicalRequestHost === canonicalCookieDomain;
    }

    // DNS suffix rules apply only when neither side is an IP. In particular,
    // `evil.10.0.0.5` must not match a cookie domain of `10.0.0.5`.
    if (canonicalRequestHost !== null || canonicalCookieDomain !== null) {
      return false;
    }

    const req = this.normalizedPreparedHost(requestHost);
    const cook = this.normalizedPreparedHost(cookieDomain);

    // Neither is an IP literal (see above), and a normalized name holds no `:`.
    return req === cook || req.endsWith('.' + cook);
  }

  private hostOnlyDomainMatches(
    requestHost: PreparedHost,
    cookieDomain: PreparedHost,
  ): boolean {
    const canonicalRequestHost = requestHost.canonicalIP;
    const canonicalCookieDomain = cookieDomain.canonicalIP;

    if (canonicalRequestHost !== null && canonicalCookieDomain !== null) {
      return canonicalRequestHost === canonicalCookieDomain;
    }

    return (
      this.normalizedPreparedHost(requestHost) ===
      this.normalizedPreparedHost(cookieDomain)
    );
  }

  /**
   * RFC 6265 §5.1.4 — request-path path-matches cookie-path when:
   * (1) identical, (2) cookie-path is a prefix and ends with `/`, or
   * (3) cookie-path is a prefix and the next request-path character is `/`.
   *
   * A single `startsWith(cookiePath + '/')` only covers (1)+(3) and breaks (2):
   * e.g. cookie `/api/` must match `/api/users` without requiring `/api//`.
   */
  private pathMatches(requestPath: string, cookiePath: string): boolean {
    if (cookiePath === '/') {
      return true;
    } else if (requestPath === cookiePath) {
      return true;
    } else if (!requestPath.startsWith(cookiePath)) {
      return false;
    } else if (cookiePath.endsWith('/')) {
      return true;
    } else {
      return (
        requestPath.length > cookiePath.length &&
        requestPath.charAt(cookiePath.length) === '/'
      );
    }
  }
}

/** What `overrideOf` answers for a method that is the class's own. */
const CLASS_METHOD: unique symbol = Symbol('CookieJar.classMethod');

/**
 * The methods a subclass or an application may replace, as the class defined them, read
 * once: compared against the live prototype, one installed on it would read as the
 * class's own and be bypassed.
 */
const DEFINED_METHODS: Readonly<
  Record<'getAllCookies' | 'getCookiesFor' | 'setCookie', unknown>
> = {
  // Kept for identity alone, never called, so read as values.
  getAllCookies: Reflect.get(CookieJar.prototype, 'getAllCookies'),
  getCookiesFor: Reflect.get(CookieJar.prototype, 'getCookiesFor'),
  setCookie: Reflect.get(CookieJar.prototype, 'setCookie'),
};

/**
 * The text after each dot in `name`, nearest first: the names it sits under, which
 * `CookieJar`'s `bucketKeysUnder` files a bucket key under and the Leave Secure Cookies
 * Alone check looks up. `name.endsWith(`.${parent}`)` holds for exactly these, but for
 * the empty text after a trailing dot, which names nothing: `com.` has no name above it.
 */
function namesAbove(name: string): string[] {
  const names: string[] = [];

  for (
    let dot = name.indexOf('.');
    dot !== -1 && dot !== name.length - 1;
    dot = name.indexOf('.', dot + 1)
  ) {
    names.push(name.slice(dot + 1));
  }

  return names;
}
