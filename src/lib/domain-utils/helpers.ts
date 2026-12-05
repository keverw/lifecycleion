import { toASCII, toUnicode } from 'tr46';
import { getPublicSuffix } from 'tldts';
import {
  asciiLowercase,
  hasNonHTTPWhitespaceEdge,
  trimHTTPWhitespace,
  trimWhere,
} from '../internal/ascii-text';

// Defense-in-depth: cap label processing to avoid pathological patterns
export const MAX_LABELS = 32;
// Extra safety: cap recursive matching steps to avoid exponential blow-ups
const STEP_LIMIT = 10_000;

// Invalid domain characters: ports, paths, fragments, brackets, userinfo, backslashes
export const INVALID_DOMAIN_CHARS = /[/?#:[\]@\\]/;

// Internal / special-use TLDs that we explicitly treat as non-PSL for wildcard-tail checks.
// Keep this list explicit—do not guess.
// Currently: 'localhost', 'local', 'test' (IANA special-use), and 'internal' (common in k8s/corporate).
// If you want to allow other names (e.g., 'lan'), add them here deliberately.
export const INTERNAL_PSEUDO_TLDS = Object.freeze(
  new Set<string>(['localhost', 'local', 'test', 'internal']),
);

/**
 * A list entry or input as every domain helper reads it: trimmed of HTTP whitespace
 * (space, tab, CR and LF), or `undefined` when other whitespace - a no-break space
 * picked up from pasted config - is left at an end. Such text is invalid and matches
 * nothing, as `normalizeOrigin` refuses it, rather than being trimmed into another entry:
 * `trim()` would take it, so `'\u00A0*'` would be the global `*`.
 */
export function readTrimmedEntry(text: string): string | undefined {
  return hasNonHTTPWhitespaceEdge(text) ? undefined : trimHTTPWhitespace(text);
}

// Helper functions for wildcard pattern validation
export function isAllWildcards(s: string): boolean {
  return s.split('.').every((l) => l === '*' || l === '**');
}

export function hasPartialLabelWildcard(s: string): boolean {
  return s.split('.').some((l) => l.includes('*') && l !== '*' && l !== '**');
}

/**
 * Check DNS length constraints for hostnames (non-throwing):
 * - each label <= 63 octets
 * - total name <= 253 characters, a trailing dot aside (255 octets on the wire)
 * - max 127 labels (theoretical DNS limit)
 * Assumes ASCII input (post-TR46 processing).
 */
export function checkDNSLength(host: string): boolean {
  // A value that is not a string is no name, as a header that was never sent is not.
  if (typeof host !== 'string') {
    return false;
  }

  const labels = host.split('.');

  // Label count cap for domains (127 is theoretical DNS limit). A trailing dot's empty
  // label is not one: `x.` 127 times is the same 127-label name as without it.
  const labelCount = labels.at(-1) === '' ? labels.length - 1 : labels.length;
  if (labelCount > 127) {
    return false;
  }

  let total = 0;
  let i = 0;

  for (const lbl of labels) {
    const isLast = i++ === labels.length - 1;

    if (lbl.length === 0) {
      // Allow only a *trailing* empty label (for FQDN with a dot)
      if (!isLast) {
        return false;
      }
      continue;
    }

    if (lbl.length > 63) {
      return false;
    }

    total += lbl.length + 1; // account for dot
  }

  // 253 characters: the 255-octet wire limit counts a length octet per label and the root,
  // so 255 characters of text are 257 on the wire - tr46's `verifyDNSLength` refuses them.
  return total > 0 ? total - 1 <= 253 : false;
}

/**
 * Check if a string is an IPv4 address
 */
export function isIPv4(str: string): boolean {
  // A string only: `RegExp.test` would read an array or boxed string as its text.
  if (typeof str !== 'string') {
    return false;
  }

  // Dotted decimal with no leading zero (`0` itself aside), as Node's `net.isIPv4` reads
  // it: the URL parser reads `010` as octal, so `010.0.0.1` names `8.0.0.1`.
  const ipv4Regex =
    /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;
  return ipv4Regex.test(str);
}

/**
 * Check if a string is an IPv6 address
 */
export function isIPv6(str: string): boolean {
  if (typeof str !== 'string') {
    return false;
  }

  // Zone identifiers are intentionally rejected to keep behavior portable across
  // Node, Bun, and browser-facing URL handling.
  // Both brackets or neither: `[::1` is no address, and the URL parser refuses it.
  const isBracketed = str.startsWith('[') && str.endsWith(']');
  if (!isBracketed && (str.startsWith('[') || str.endsWith(']'))) {
    return false;
  }

  const cleaned = isBracketed ? str.slice(1, -1) : str;
  if (cleaned.includes('%')) {
    return false;
  }

  // Asked of the URL parser, as the hosts it compares come from it: a hand-written
  // pattern would miss valid embedded-IPv4 forms (`1:2:3:4:5:6:1.2.3.4`,
  // `1:2:3:4:5::1.2.3.4`), and `normalizeOrigin` would then drop such a host's brackets,
  // leaving its port indistinguishable from the address. Only hex digits, colons and
  // dots first, so nothing past the brackets can make the probe URL parse.
  if (!/^[0-9a-f:.]+$/i.test(cleaned) || !cleaned.includes(':')) {
    return false;
  }

  // An address ends in a colon only as `::`. Bun's URL parser takes a stray one after a
  // `::` form (`::1:`), which Node's and the WHATWG URL standard refuse.
  if (cleaned.endsWith(':') && !cleaned.endsWith('::')) {
    return false;
  }

  try {
    new URL(`http://[${cleaned}]/`);
    return true;
  } catch {
    return false;
  }
}

/** The special schemes other than `file`: their host follows any run of slashes. */
const SPECIAL_HOST_SCHEMES: ReadonlySet<string> = new Set([
  'ftp',
  'http',
  'https',
  'ws',
  'wss',
]);

/** A URL's scheme, lowercased, and the text after its colon; `undefined` for none. */
function readScheme(text: string): { name: string; rest: string } | undefined {
  const scheme = /^([a-z][a-z\d+\-.]*):/i.exec(text);

  return scheme === null
    ? undefined
    : { name: asciiLowercase(scheme[1]), rest: text.slice(scheme[0].length) };
}

/**
 * The authority `text` gives, found as the URL standard's parser finds one, or
 * `undefined` when it gives none (a path, query or fragment):
 * - a special scheme but `file` (`http`, `https`, `ws`, `wss`, `ftp`): past the scheme
 *   and any slashes or backslashes after it - or, relative to a base of the same scheme,
 *   only when two of them follow, `http:x` and `http:/x` being paths on it - up to the
 *   first `/`, `\`, `?` or `#`;
 * - `file`: past exactly two slashes or backslashes, up to the first of those;
 * - any other scheme: past `//`, up to the first `/`, `?` or `#`.
 *
 * Text with no scheme gives one only relative to `baseScheme`'s URL, by that scheme's
 * rule, after its slashes.
 */
function urlAuthority(
  text: string,
  baseScheme: string | undefined,
): string | undefined {
  const scheme = readScheme(text);
  const name = scheme?.name ?? baseScheme;
  if (name === undefined) {
    return undefined;
  }

  const rest = scheme?.rest ?? text;
  // Relative text is a network-path reference only past two slashes, as is a special
  // scheme's text past its colon relative to a base of that scheme.
  const doesNeedTwoSlashes = scheme === undefined || name === baseScheme;

  if (SPECIAL_HOST_SCHEMES.has(name)) {
    if (doesNeedTwoSlashes && !/^[/\\]{2}/.test(rest)) {
      return undefined;
    }

    return /^[/\\]*([^/\\?#]*)/.exec(rest)?.[1];
  }

  if (name === 'file') {
    return /^[/\\]{2}([^/\\?#]*)/.exec(rest)?.[1];
  }

  return /^\/\/([^/?#]*)/.exec(rest)?.[1];
}

/** Whether `authority`'s host, past any userinfo, puts brackets around no IPv6 address. */
function hasBracketedNonAddress(authority: string | undefined): boolean {
  if (authority === undefined) {
    return false;
  }

  // By index, not a pattern, which would rescan from each `[` of a host with no `]`.
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  const open = host.indexOf('[');
  const close = open === -1 ? -1 : host.indexOf(']', open);

  return close !== -1 && !isIPv6(host.slice(open + 1, close));
}

/** `text` as the URL parser reads it: tabs and newlines removed, C0 controls and spaces trimmed. */
export function urlParserText(text: string): string {
  return trimWhere(text.replace(/[\t\n\r]/g, ''), (code) => code <= 0x20);
}

/**
 * `new URL(input, base)`, held to the URL standard where a runtime's parser is looser:
 * a host in brackets that is no IPv6 address (`http://[::1:]/`, `foo://[::1:]`) is
 * refused, as the standard and Node's parser refuse it, where Bun's reads it as `[::1]` -
 * and a request there would go to `[::1]` on Bun and fail on Node. Refused with the
 * `TypeError` the parser throws for any URL it cannot read (`Invalid URL`,
 * `ERR_INVALID_URL`), so every caller's handling of an unreadable URL applies. Asked of
 * the text, before it is parsed: the parsed URL no longer shows it. A `URL` passed in was
 * parsed already, and is taken as it is; anything else is read as its text once, as the
 * parser would read it.
 */
export function parseURL(input: string | URL, base?: string | URL): URL {
  const inputValue = input instanceof URL ? input : String(input);
  let baseValue: string | URL | undefined;
  let baseScheme: string | undefined;

  if (base instanceof URL) {
    baseValue = base;
    baseScheme = asciiLowercase(base.protocol.slice(0, -1));
  } else if (base !== undefined) {
    baseValue = String(base);
    const baseText = urlParserText(baseValue);
    if (hasBracketedNonAddress(urlAuthority(baseText, undefined))) {
      throw invalidURLError();
    }

    baseScheme = readScheme(baseText)?.name;
  }

  if (
    typeof inputValue === 'string' &&
    hasBracketedNonAddress(urlAuthority(urlParserText(inputValue), baseScheme))
  ) {
    throw invalidURLError();
  }

  return baseValue === undefined
    ? new URL(inputValue)
    : new URL(inputValue, baseValue);
}

/**
 * `url`'s origin as the URL standard serializes it, on every runtime: a `blob:` URL's is
 * that of the URL it wraps, read through {@link parseURL} - so `blob:http://[::1:]/x`,
 * whose inner URL does not parse, has the opaque origin `'null'`, where Bun's `origin`
 * reads it as `http://[::1]` - and an http(s) one only; any other URL's is its `origin`.
 */
export function urlOrigin(url: URL): string {
  if (url.protocol !== 'blob:') {
    return url.origin;
  }

  try {
    const inner = parseURL(url.pathname);
    return inner.protocol === 'http:' || inner.protocol === 'https:'
      ? inner.origin
      : 'null';
  } catch {
    return 'null';
  }
}

/** The error the URL parser throws for a URL it cannot read, without the input it names. */
function invalidURLError(): TypeError {
  return Object.assign(new TypeError('Invalid URL'), {
    code: 'ERR_INVALID_URL',
  });
}

/**
 * Check if a string is an IP address (IPv4 or IPv6)
 */
export function isIPAddress(str: string): boolean {
  return typeof str === 'string' && (isIPv4(str) || isIPv6(str));
}

/**
 * Whether `label` is what WHATWG's host parser reads as a number - decimal digits, or
 * `0x` and hex digits - so a host whose last label it is must be an IPv4 address. Shared
 * by the IPv4 reader, the wildcard-tail guard and the public-suffix override check, so
 * they read alike.
 */
export function endsInANumber(label: string): boolean {
  return /^(?:\d+|0x[0-9a-f]*)$/i.test(label);
}

/**
 * How the URL parser reads `host` as an IPv4 address, asked of the parser itself:
 * `undefined` when it does not take the host for one, `{ address }` when it does, and
 * `{}` when it takes it for one and refuses it - such a host is no URL's host at all.
 *
 * The parser reads a host as IPv4 when, after percent-decoding and IDNA mapping, its last
 * label is a number (decimal, or `0x` hex): `2130706433` and `0x7f.1` are `127.0.0.1`,
 * and so are `127.0.0.%31`, `127.0.0.①` and `１２７.0.0.1`; `192.168.1.08` (an octal
 * label with an 8) and `a.2.3.4` are refused. Imitating that mapping here would miss one
 * spelling after another, so the mapping is the parser's: a host parsed with a label
 * appended (`<host>.a`) comes back mapped but never read as an address, which shows the
 * last label as the parser sees it, and the plain parse then gives the address or throws.
 *
 * Only a bare host is asked about. The parser reads a whole authority, so a port,
 * userinfo, path, query or fragment would be dropped from the answer rather than refused.
 */
export function readURLParserIPv4(
  host: string,
): { address?: string } | undefined {
  // Not stripped of a trailing dot here: the empty last label is dropped once, below,
  // after decoding - stripping one here as well would read `1.2.3.4..` as `1.2.3.4`.
  const text = host;

  if (text === '' || /[@/\\?#:[\]\s]/.test(text)) {
    return undefined;
  }

  // Plain ASCII - letters, digits, hyphens and dots - the parser maps only by lowercasing,
  // so its last label is read here, and a name that does not end in a number (most) is
  // no address without a URL parse.
  if (/^[A-Za-z0-9.-]+$/.test(text)) {
    const plainLabels = text.split('.');
    if (plainLabels.length > 1 && plainLabels.at(-1) === '') {
      plainLabels.pop();
    }
    if (!endsInANumber(plainLabels.at(-1) ?? '')) {
      return undefined;
    }
  }

  let mapped: string;
  try {
    mapped = new URL(`http://${text}.a/`).hostname;
  } catch {
    return undefined;
  }

  // WHATWG's "ends in a number" drops one empty last label first: a trailing dot that
  // appears only once decoded (`127.0.0.1%2e`) still leaves `1` as the last label.
  const labels = mapped.slice(0, -'.a'.length).split('.');
  if (labels.length > 1 && labels.at(-1) === '') {
    labels.pop();
  }
  const lastLabel = labels.at(-1) ?? '';

  if (!endsInANumber(lastLabel)) {
    return undefined;
  }

  try {
    const address = new URL(`http://${text}/`).hostname;
    return isIPv4(address) ? { address } : {};
  } catch {
    return {};
  }
}

/**
 * `host` as the canonical IP address the URL parser reads it as; `''` for a host the
 * parser takes for an IPv4 address and refuses, which is no host at all; `null` when it
 * is not an IP literal and is read as a name.
 *
 * Only for a whole host: the labels of a wildcard pattern go through
 * `normalizeDomainName`, which never asks, so the `127` of `*.127.0.0.1` stays a label
 * rather than becoming the address `0.0.0.127`.
 */
function canonicalizeIPAddressLiteral(host: string): string | null {
  const isBracketed = host.startsWith('[') && host.endsWith(']');

  if (isIPv6(host)) {
    return canonicalizeBracketedIPv6Content(host.replace(/^\[|\]$/g, ''));
  }

  // Only a bare address is an IP literal. The URL parser reads a whole authority, so
  // `127.0.0.1:8080`, `x@127.0.0.1`, `127.0.0.1/evil.com` and `[::1]:8080` would come
  // back as their address with the port, userinfo or path dropped - an allowlist entry
  // written as `IP:port` would then match every port on that address, where
  // `example.com:8080` is refused. A port, a path, a query, a fragment or userinfo makes
  // it no host at all.
  if (/[@/\\?#]/.test(host) || (host.includes(':') && !isBracketed)) {
    return null;
  }

  // A bracketed host `isIPv6` refuses is no address: what the URL parser reads between
  // brackets is hex digits, colons and dots alone, which `isIPv6` reads as it does. A
  // tab, CR or LF inside is refused, not deleted as the URL parser deletes it: `[::\t1]`
  // is no address, as `validateConfigEntry` says. Regular domain normalization then
  // refuses the brackets.
  if (isBracketed) {
    return null;
  }

  const ipv4 = readURLParserIPv4(host);

  if (ipv4 === undefined) {
    return null;
  }

  // Refused by the parser: `''`, not a name. Read as a name it would be matched as one -
  // `1.2.3.08` against itself - though no request can ever carry it.
  return ipv4.address ?? '';
}

/**
 * Canonicalize IPv6 literal content for deterministic origin comparison.
 * Uses the platform URL parser so the result matches WHATWG URL origin semantics.
 */
export function canonicalizeBracketedIPv6Content(content: string): string {
  if (typeof content !== 'string') {
    return '';
  }

  try {
    const url = parseURL(`http://[${content}]/`);
    return url.hostname.replace(/^\[|\]$/g, '');
  } catch {
    // Callers normally validate before canonicalizing; keep this helper
    // non-throwing as a defensive fallback.
    return asciiLowercase(content);
  }
}

/**
 * Extract the fixed tail (non-wildcard labels) after the last wildcard in a pattern.
 * Returns the labels that come after the rightmost wildcard in the pattern.
 *
 * @param patternLabels - Array of pattern labels (e.g., ["*", "api", "example", "com"])
 * @returns Object with fixedTailStart index and fixedTail labels array
 */
export function extractFixedTailAfterLastWildcard(
  patternLabels: readonly string[],
): {
  fixedTailStart: number;
  fixedTail: string[];
} {
  // Find the rightmost wildcard
  let lastWildcardIdx = -1;
  for (let i = patternLabels.length - 1; i >= 0; i--) {
    const lbl = patternLabels[i];
    if (lbl === '*' || lbl === '**') {
      lastWildcardIdx = i;
      break;
    }
  }

  const fixedTailStart = lastWildcardIdx + 1;
  const fixedTail = patternLabels.slice(fixedTailStart);

  return { fixedTailStart, fixedTail };
}

/**
 * Internal recursive helper for wildcard label matching
 */
function matchesWildcardLabelsInternal(
  domainLabels: readonly string[],
  patternLabels: readonly string[],
  domainIndex: number,
  patternIndex: number,
  counter: { count: number },
): boolean {
  if (++counter.count > STEP_LIMIT) {
    return false;
  }

  while (patternIndex < patternLabels.length) {
    const patternLabel = patternLabels[patternIndex];

    if (patternLabel === '**') {
      const isLeftmost = patternIndex === 0;

      // ** at index 0 means "1+ labels" while interior ** is "0+"
      // If leftmost, require at least one domain label
      if (isLeftmost) {
        for (let i = domainIndex + 1; i <= domainLabels.length; i++) {
          if (
            matchesWildcardLabelsInternal(
              domainLabels,
              patternLabels,
              i,
              patternIndex + 1,
              counter,
            )
          ) {
            return true;
          }
        }
        return false;
      }

      // Interior **: zero-or-more
      if (
        matchesWildcardLabelsInternal(
          domainLabels,
          patternLabels,
          domainIndex,
          patternIndex + 1,
          counter,
        )
      ) {
        return true;
      }

      // Try matching one or more labels
      for (let i = domainIndex + 1; i <= domainLabels.length; i++) {
        if (
          matchesWildcardLabelsInternal(
            domainLabels,
            patternLabels,
            i,
            patternIndex + 1,
            counter,
          )
        ) {
          return true;
        }
      }
      return false;
    } else if (patternLabel === '*') {
      // * matches exactly one label
      if (domainIndex >= domainLabels.length) {
        return false; // Not enough domain labels
      }
      domainIndex++;
      patternIndex++;
    } else {
      // Exact label match
      if (
        domainIndex >= domainLabels.length ||
        domainLabels[domainIndex] !== patternLabel
      ) {
        return false;
      }
      domainIndex++;
      patternIndex++;
    }
  }

  // All pattern labels matched, check if all domain labels are consumed
  return domainIndex === domainLabels.length;
}

/**
 * Match domain labels against wildcard pattern labels
 */
export function matchesWildcardLabels(
  domainLabels: readonly string[],
  patternLabels: readonly string[],
): boolean {
  const counter = { count: 0 };
  return matchesWildcardLabelsInternal(
    domainLabels,
    patternLabels,
    0,
    0,
    counter,
  );
}

/**
 * The label match behind {@link matchesCompiledWildcard}, for a pattern already split
 * and checked: the labels up to and including its last wildcard, and the fixed tail
 * after it.
 */
function matchesSplitPattern(
  domainLabels: readonly string[],
  leftPatternLabels: readonly string[],
  fixedTail: readonly string[],
): boolean {
  // Domain must be at least as long as the fixed tail
  if (domainLabels.length < fixedTail.length) {
    return false;
  }

  // Match fixed tail exactly (right-aligned)
  for (let i = 0; i < fixedTail.length; i++) {
    const domainLabel =
      domainLabels[domainLabels.length - fixedTail.length + i];
    const patternLabel = fixedTail[i];
    if (patternLabel !== domainLabel) {
      return false;
    }
  }

  // Now match the left side (which may include wildcards and fixed labels)
  const remainingDomainLabels = domainLabels.slice(
    0,
    domainLabels.length - fixedTail.length,
  );

  if (leftPatternLabels.length === 0) {
    // No left pattern, so only the fixed tail is required
    return remainingDomainLabels.length === 0;
  }

  return matchesWildcardLabels(remainingDomainLabels, leftPatternLabels);
}

/**
 * Normalize Unicode dot variants to ASCII dots for consistent IP and domain handling
 * @param s - String that may contain Unicode dot variants
 * @returns String with Unicode dots normalized to ASCII dots
 */
export function toAsciiDots(s: string): string {
  return s.replace(/[．。｡]/g, '.'); // fullwidth/japanese/halfwidth
}

/**
 * Normalize a domain name for consistent comparison
 * Handles trim, lowercase, a single trailing-dot FQDN form, NFC normalization,
 * and punycode conversion for IDN safety. Returns the canonical host form
 * without a trailing dot. Repeated trailing dots are rejected as invalid.
 * IP literals are canonicalized to a stable WHATWG URL-compatible form.
 */
export function normalizeDomain(domain: string): string {
  // `''`, the invalid-input sentinel, for a value that is not a string - a `Host` header
  // that was never sent - as for any other text that names no host.
  return typeof domain === 'string' ? normalizeHostText(domain, true) : '';
}

/**
 * A name normalized as {@link normalizeDomain} normalizes one, but never read as an IP
 * address. For text the URL parser does not read as a host of a special scheme: a label
 * of a wildcard pattern (`127` alone is the address `0.0.0.127` to the parser, but it is
 * a label here), or the opaque host of a non-special scheme (`foo://a.2.3.4`), which the
 * parser keeps as written.
 */
export function normalizeDomainName(label: string): string {
  return normalizeHostText(label, false);
}

/**
 * A cheap guard before any parsing - IP canonicalization, TR46 - on a host or a pattern:
 * one past 8,192 characters, or with a label past 1,024, is refused unparsed. Both far
 * exceed anything that could normalize within DNS's 253 characters and 63 per label; the
 * real limits are held on the ASCII result, since a raw count is wrong both ways round (a
 * label typed decomposed is longer than it normalizes to, and TR46 drops characters such
 * as a soft hyphen). Shared by exact entries and every wildcard path, before they split a
 * pattern into labels, so none can disagree on it.
 */
export function isHostTooLongToNormalize(text: string): boolean {
  return text.length > 8192 || hasLabelLongerThan(text, 1024);
}

/** Whether any `.`-separated label of `host` is longer than `max` - one pass, no split. */
function hasLabelLongerThan(host: string, max: number): boolean {
  let run = 0;

  for (let index = 0; index < host.length; index++) {
    run = host.charCodeAt(index) === 0x2e ? 0 : run + 1;

    if (run > max) {
      return true;
    }
  }

  return false;
}

/**
 * The TR46 options every host is mapped to ASCII with - by the domain matchers, the
 * `hosts` filters and the cookie jar - so all of them agree on which hosts normalize, and
 * to what. They follow the WHATWG URL parser, which browsers use:
 *
 * - `checkHyphens` off: it would also refuse a `--` in a label's third and fourth
 *   characters - `r3---sn-abc.googlevideo.com`, a real CDN host any URL carries.
 * - `useSTD3ASCIIRules` off, so a label may carry `_`: the URL standard and DNS both allow
 *   it (`a_b.example.com`, `my_service`), and browsers send such origins. It lets through
 *   `!`, `*`, `$` and the rest as well, which each caller refuses itself.
 * - Non-transitional processing, as modern browsers map (`ß` stays `ß`).
 * - `verifyDNSLength` off: each caller checks the lengths itself (see `checkDNSLength`).
 */
export const HOST_TO_ASCII_OPTIONS = Object.freeze({
  useSTD3ASCIIRules: false,
  checkHyphens: false,
  checkBidi: true,
  checkJoiners: true,
  transitionalProcessing: false,
  verifyDNSLength: false,
});

function normalizeHostText(domain: string, isWholeHost: boolean): string {
  let trimmed = readTrimmedEntry(domain);

  if (trimmed === undefined) {
    return '';
  }

  // Normalize Unicode dots BEFORE checking IP for consistent behavior
  trimmed = toAsciiDots(trimmed);

  // Allow a single trailing dot for FQDNs, but reject repeated trailing dots - by
  // `endsWith`, not `/\.\.+$/`, which backtracks quadratically over a long run of dots
  // that does not end the string (40,000 dots then `x`: most of a second).
  if (trimmed.endsWith('..') || isHostTooLongToNormalize(trimmed)) {
    return '';
  }

  // Asked with its trailing dot, if any: the parser drops one empty last label in all,
  // counting one that appears only once decoded, so `1.2.3.4%2e.` is the name `1.2.3.4..`
  // to it and not the address `1.2.3.4`.
  const hostAsWritten = trimmed;
  const didHaveTrailingDot = trimmed.endsWith('.');

  if (didHaveTrailingDot) {
    trimmed = trimmed.slice(0, -1);
  }

  // Canonicalize IP literals up front so exact host checks line up with WHATWG URL parsing.
  const canonicalIPAddress = isWholeHost
    ? canonicalizeIPAddressLiteral(hostAsWritten)
    : null;
  if (canonicalIPAddress !== null) {
    return canonicalIPAddress;
  }

  // Neither lowercased nor NFC-normalized first: TR46 maps, then normalizes, as the URL
  // parser does. JavaScript's `toLowerCase` turns a word-final `Σ` into the final sigma
  // `ς` (`ΑΣ-b.com`), and NFC before mapping reorders a combining mark that maps to a
  // letter (U+0345 is `ι`) - either way an entry would match a different domain from the
  // one a browser sends for it.
  const normalized = trimmed;

  try {
    // `HOST_TO_ASCII_OPTIONS` lets through `!`, `*`, `$` and the rest, which no host name
    // uses and every pattern here would misread - so the ASCII result is held to letters,
    // digits, hyphens and `_` below.
    const ascii = toASCII(normalized, HOST_TO_ASCII_OPTIONS);
    if (!ascii) {
      throw new Error('TR46 processing failed');
    }
    if (!/^[a-z0-9_.-]+$/.test(ascii)) {
      return '';
    }
    // A trailing dot mapping exposed: a character IDNA maps to nothing after a dot
    // (`example.com.` + a soft hyphen) is `example.com.` once mapped. One trailing dot in
    // all is the FQDN form and dropped; two is the `example.com..` the parser refuses.
    if (ascii.endsWith('.')) {
      if (didHaveTrailingDot || ascii.endsWith('..')) {
        return '';
      }

      return normalizeHostText(ascii.slice(0, -1), isWholeHost);
    }
    // On the Unicode form of each label: an IDN label starting or ending with a hyphen
    // (`-ñ`) is `xn----rga` once encoded, which hides the hyphen from a check on `ascii`.
    // Decoded only where there is something to decode: a label without `xn--` is its
    // own Unicode form.
    const unicodeLabels = ascii.includes('xn--')
      ? toUnicode(ascii, { useSTD3ASCIIRules: false }).domain.split('.')
      : ascii.split('.');
    if (
      unicodeLabels.some(
        (label) => label.startsWith('-') || label.endsWith('-'),
      )
    ) {
      return '';
    }
    // Enforce DNS length constraints post-TR46
    return checkDNSLength(ascii) ? ascii : ''; // return sentinel on invalid DNS lengths
  } catch {
    // On TR46 failure, return sentinel empty-string to signal invalid hostname
    return '';
  }
}

/**
 * Normalize a wildcard domain pattern by preserving wildcard labels
 * and punycode only non-wildcard labels. Also trims and removes
 * a trailing dot if present.
 */
export function normalizeWildcardPattern(pattern: string): string {
  // Not NFC-normalized first: each label goes through TR46, which normalizes after
  // mapping, as the URL parser does (see `normalizeHostText`).
  // Trimmed of HTTP whitespace only: any other whitespace left is refused below.
  let trimmed = toAsciiDots(trimHTTPWhitespace(pattern));

  // The whole pattern, before it is split into labels that each pass the per-label
  // guard alone (see `isHostTooLongToNormalize`).
  if (isHostTooLongToNormalize(trimmed)) {
    return '';
  }

  // Refuse non-domain characters (ports, paths, fragments, brackets, userinfo, backslashes)
  if (INVALID_DOMAIN_CHARS.test(trimmed)) {
    return ''; // sentinel for invalid pattern
  }

  // Whitespace inside the pattern too: each label is trimmed on its own, so `*.example
  // .com` would otherwise match `a.example.com`, where the exact entry `example .com` is
  // refused.
  if (/\s/.test(trimmed)) {
    return '';
  }

  if (trimmed.endsWith('.')) {
    trimmed = trimmed.slice(0, -1);

    // `*.` is a subdomain pattern with no domain - a `*.${base}` whose base is empty -
    // not the global `*`, which it would otherwise become, matching every host past the
    // `allowGlobalWildcard` gate that only reads the pattern as written.
    if (trimmed === '*') {
      return '';
    }
  }

  const labels = trimmed.split('.');

  // Reject empty labels post-split early (e.g., *..example.com)
  // This avoids double dots slipping to punycode
  for (const lbl of labels) {
    if (lbl.length === 0) {
      return ''; // sentinel for invalid pattern (no empty labels)
    }
  }

  const normalizedLabels = [];
  for (const lbl of labels) {
    if (lbl === '*' || lbl === '**') {
      normalizedLabels.push(lbl);
      continue;
    }

    const nd = normalizeDomainName(lbl);

    if (nd === '') {
      // Invalid label after normalization
      return ''; // sentinel for invalid pattern
    }

    normalizedLabels.push(nd);
  }

  // Held to DNS's lengths as the shortest name it can match: a one-character label for
  // each `*`, and for a leftmost `**`, which matches one or more; none for an interior
  // `**`, which matches zero or more. A pattern whose fixed labels already fill the name
  // matches no host once a wildcard label is added.
  const shortestMatch = normalizedLabels.flatMap((lbl, index) =>
    lbl === '*' || (lbl === '**' && index === 0)
      ? ['a']
      : lbl === '**'
        ? []
        : [lbl],
  );
  if (!checkDNSLength(shortestMatch.join('.'))) {
    return ''; // sentinel for invalid pattern
  }

  return normalizedLabels.join('.');
}

/** Whether a tail is itself a pseudo-TLD or a public suffix. */
function isSuffixTail(tail: string): boolean {
  if (INTERNAL_PSEUDO_TLDS.has(tail)) {
    return true;
  }

  const ps = getPublicSuffix(tail);
  return ps !== null && ps === tail;
}

/**
 * Whether a tail sits under an ICANN Public Suffix List wildcard rule (`*.kawasaki.jp`,
 * `*.ck`), where every label directly beneath it is itself a public suffix - so a wildcard
 * over it would match the suffix `foo.kawasaki.jp` and the apex `city.kawasaki.jp`, or,
 * as a suffix tail, no host but the rule's exceptions, since a host under a public suffix
 * beneath the tail is never matched (see `matchesCompiledWildcard`). Told by asking for
 * the suffix of a made-up label under the tail.
 */
function isUnderSuffixWildcardRule(tail: string): boolean {
  const probe = `lifecycleion-tail-probe.${tail}`;
  return getPublicSuffix(probe) === probe;
}

/**
 * How a wildcard pattern is compiled. `allowSuffixTails` accepts one whose fixed tail is a
 * public suffix or pseudo-TLD (`*.com`, `*.internal`), which names that suffix's hosts as
 * written: for a filter that picks which of the caller's own requests a callback sees.
 * A host whose own ICANN public suffix lies beneath the tail - another registrant's,
 * such as `evil.os.hedmark.no` under `**.hedmark.no` - is still never matched, as the
 * pattern did not name that suffix, and a tail under a Public Suffix List wildcard rule
 * (`*.kawasaki.jp`), every label beneath which is such a suffix, is refused either way.
 */
export interface WildcardMatchOptions {
  allowSuffixTails?: boolean;
}

/** Why {@link readWildcardTailRefusal} refuses a tail. */
export type WildcardTailRefusal =
  'no-tail' | 'ip' | 'numeric' | 'suffix-wildcard-rule' | 'suffix';

/**
 * Why a wildcard pattern's fixed tail - the labels after its last wildcard - leaves it
 * matching no host, or `undefined` when it does not: there is none (`no-tail`), it is an
 * IP address (`ip`), it ends in a numeric label (`numeric`: the URL parser reads any host
 * ending in one as IPv4, so a host under it is an address or no URL's host at all), it
 * sits under a Public Suffix List wildcard rule (`suffix-wildcard-rule`: `*.kawasaki.jp`),
 * or - unless `allowSuffixTails` (see {@link WildcardMatchOptions}) - it is a public
 * suffix or pseudo-TLD (`suffix`: `*.com`, `**.co.uk`, `*.local`). The one tail rule the
 * matcher and the validators share.
 */
export function readWildcardTailRefusal(
  fixedTail: readonly string[],
  options: WildcardMatchOptions = {},
): WildcardTailRefusal | undefined {
  if (fixedTail.length === 0) {
    return 'no-tail';
  }

  const tail = fixedTail.join('.');

  if (isIPAddress(tail)) {
    return 'ip';
  }

  if (endsInANumber(fixedTail.at(-1) ?? '')) {
    return 'numeric';
  }

  if (options.allowSuffixTails !== true && isSuffixTail(tail)) {
    return 'suffix';
  }

  return isUnderSuffixWildcardRule(tail) ? 'suffix-wildcard-rule' : undefined;
}

/** Whether {@link readWildcardTailRefusal} refuses a tail. */
export function isUnmatchableWildcardTail(
  fixedTail: readonly string[],
  options: WildcardMatchOptions = {},
): boolean {
  return readWildcardTailRefusal(fixedTail, options) !== undefined;
}

/**
 * A wildcard pattern read once - normalized, split, and checked as far as it can be
 * without a host - for {@link matchesCompiledWildcard} to match any number of hosts
 * against. The pattern half of `matchesWildcardDomain`, which is the two together.
 */
export type CompiledWildcardPattern =
  /** `*` alone, which matches every host the normalizer reads, IPs included. */
  | { readonly kind: 'global' }
  | {
      readonly kind: 'labels';
      /** The labels up to and including the last wildcard. */
      readonly leftLabels: readonly string[];
      /** The labels after it, matched exactly. */
      readonly fixedTail: readonly string[];
      /** {@link fixedTail} joined, for the public-suffix check of a match. */
      readonly tail: string;
    };

const GLOBAL_WILDCARD: CompiledWildcardPattern = { kind: 'global' };

/**
 * `pattern` compiled for {@link matchesCompiledWildcard}, or `undefined` for one that
 * matches no host: not a wildcard, all wildcards (`*.*`), too many labels, or with a tail
 * {@link isUnmatchableWildcardTail} refuses.
 */
export function compileWildcardPattern(
  pattern: string,
  options: WildcardMatchOptions = {},
): CompiledWildcardPattern | undefined {
  // Normalize pattern preserving wildcard labels and trailing dot handling
  const normalizedPattern = normalizeWildcardPattern(pattern);
  if (!normalizedPattern || !normalizedPattern.includes('*')) {
    return undefined;
  }

  // Allow single "*" as global wildcard - matches both domains and IP addresses
  if (normalizedPattern === '*') {
    return GLOBAL_WILDCARD;
  }

  // Reject other all-wildcards patterns (e.g., "*.*", "**.*"), and pathological label
  // counts, which the label match refuses for any host.
  const labels = normalizedPattern.split('.');
  if (isAllWildcards(normalizedPattern) || labels.length > MAX_LABELS) {
    return undefined;
  }

  // PSL/IP tail guard: this prevents patterns like "*.com" or "**.co.uk" from matching,
  // unless `allowSuffixTails` accepts a suffix tail (an IP tail, or one under a PSL
  // wildcard rule, is refused either way).
  const { fixedTailStart, fixedTail } =
    extractFixedTailAfterLastWildcard(labels);
  if (isUnmatchableWildcardTail(fixedTail, options)) {
    return undefined;
  }

  return {
    kind: 'labels',
    leftLabels: labels.slice(0, fixedTailStart),
    fixedTail,
    // A leading `**` takes at least one label, so `**.example.com` never matches
    // `example.com` itself (see `matchesWildcardLabelsInternal`).
    tail: fixedTail.join('.'),
  };
}

/**
 * A normalized host's ICANN public suffix, as {@link matchesCompiledWildcard} checks a
 * match against it: read without tldts's own hostname check, which answers `null` for a
 * label with a hyphen at an edge (`evil-.os.hedmark.no`) - a host the URL parser, and so a
 * `hosts` filter, reads (see `public-suffix.ts`). Exported so a caller checking one host
 * against many patterns can read it once.
 */
export function wildcardHostSuffix(normalizedDomain: string): string | null {
  return getPublicSuffix(normalizedDomain, { validateHostname: false });
}

/**
 * A host's {@link wildcardHostSuffix}, read on the first call and kept for the rest: one
 * host checked against several patterns looks it up once, and only if one matches.
 */
export function lazyWildcardHostSuffix(
  normalizedDomain: string,
): () => string | null {
  let suffix: string | null | undefined;
  return () =>
    suffix === undefined
      ? (suffix = wildcardHostSuffix(normalizedDomain))
      : suffix;
}

/**
 * Whether a host, already normalized by `normalizeDomain`, matches a compiled pattern.
 * `isIP` is whether that host is an IP address, when the caller already knows it - one
 * host checked against several patterns is asked once - and `readSuffix` reads its public
 * suffix, for such a caller to read once (see `lazyWildcardHostSuffix`).
 */
export function matchesCompiledWildcard(
  normalizedDomain: string,
  compiled: CompiledWildcardPattern,
  isIP?: boolean,
  readSuffix?: () => string | null,
): boolean {
  if (normalizedDomain === '') {
    return false; // invalid domain cannot match
  }

  if (compiled.kind === 'global') {
    return true;
  }

  // Do not wildcard-match IP addresses with non-global patterns; only exact IP matches
  // are supported elsewhere
  if (isIP ?? isIPAddress(normalizedDomain)) {
    return false;
  }

  const domainLabels = normalizedDomain.split('.');
  if (domainLabels.length > MAX_LABELS) {
    return false;
  }

  if (
    !matchesSplitPattern(domainLabels, compiled.leftLabels, compiled.fixedTail)
  ) {
    return false;
  }

  // Nor a host whose public suffix lies beneath the tail: a suffix the list names under a
  // tail that is not one (`os.hedmark.no` under `hedmark.no`) makes the host - and what
  // sits under it, `evil.os.hedmark.no` - another registrant's, as a tail over a suffix
  // would (see `isUnmatchableWildcardTail`). Asked of a match alone, as a host the
  // pattern does not cover needs no lookup.
  const tail = compiled.tail;
  const suffix = readSuffix
    ? readSuffix()
    : wildcardHostSuffix(normalizedDomain);
  return !(
    suffix !== null &&
    suffix.length > tail.length &&
    suffix.endsWith(`.${tail}`)
  );
}
