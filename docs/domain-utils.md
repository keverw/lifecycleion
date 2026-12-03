# domain-utils

Hardened helpers for normalizing and matching domains and origins used in CORS and routing. Includes IDNA/TR46 normalization, IPv6 literals, and robust wildcard semantics.

<!-- toc -->

- [Usage](#usage)
- [Overview](#overview)
- [Quick Start](#quick-start)
- [Wildcard Semantics](#wildcard-semantics)
- [Security Hardening](#security-hardening)
- [API](#api)
  - [normalizeDomain](#normalizedomain)
  - [safeParseURL](#safeparseurl)
  - [normalizeOrigin](#normalizeorigin)
  - [parseHostHeader](#parsehostheader)
  - [matchesWildcardDomain](#matcheswildcarddomain)
  - [matchesWildcardOrigin](#matcheswildcardorigin)
  - [matchesDomainList](#matchesdomainlist)
  - [matchesOriginList](#matchesoriginlist)
  - [matchesCORSCredentialsList](#matchescorscredentialslist)
  - [matchesHostFilter](#matcheshostfilter)
  - [validateHostFilterEntry](#validatehostfilterentry)
  - [validateConfigEntry](#validateconfigentry)
  - [isIPAddress](#isipaddress)
  - [isIPv4](#isipv4)
  - [isIPv6](#isipv6)
  - [canonicalizeBracketedIPv6Content](#canonicalizebracketedipv6content)
  - [checkDNSLength](#checkdnslength)
  - [getDomain](#getdomain)
  - [getSubdomain](#getsubdomain)
  - [isApexDomain](#isapexdomain)
  - [Types](#types)
- [Parsing Host Headers](#parsing-host-headers)
- [Configuration & Validation](#configuration--validation)
  - [Validate at Startup](#validate-at-startup)
- [End-to-End Example](#end-to-end-example)
- [Recommended Defaults](#recommended-defaults)
  - [Quick Rules](#quick-rules)
  - [Behavior Notes](#behavior-notes)
  - [Defaults by Function](#defaults-by-function)
  - [Global Wildcard and Credentials](#global-wildcard-and-credentials)
  - [Operational Guidance](#operational-guidance)
- [Choose the Right Helper](#choose-the-right-helper)
- [Common Recipes](#common-recipes)

<!-- tocstop -->

## Usage

```typescript
import {
  normalizeDomain,
  safeParseURL,
  normalizeOrigin,
  parseHostHeader,
  matchesWildcardDomain,
  matchesWildcardOrigin,
  matchesDomainList,
  matchesOriginList,
  matchesCORSCredentialsList,
  matchesHostFilter,
  validateHostFilterEntry,
  validateConfigEntry,
  isIPAddress,
  isIPv4,
  isIPv6,
  canonicalizeBracketedIPv6Content,
  checkDNSLength,
  getDomain,
  getSubdomain,
  isApexDomain,
  type ParsedHost,
  type WildcardKind,
  type ValidationResult,
} from 'lifecycleion/domain-utils';
```

## Overview

- Consistent origin/domain normalization across environments
- Safer wildcard matching (rejects `*.com`, forbids partial-label wildcards, IP-tail guard)
- Protocol-aware origin wildcards with scheme enforcement (e.g., `https://*`, `https://*.example.com`)

## Quick Start

Pick a helper for your scenario and validate entries at startup:

- **Public APIs (no credentials)**: `matchesOriginList` + `validateConfigEntry(..., "origin")`
- **Credentials (exact only)**: `matchesCORSCredentialsList`
- **Credentials (subdomains)**: `matchesCORSCredentialsList(..., { allowWildcardSubdomains: true })` + `validateConfigEntry` Only host subdomain wildcards are honored in credentials mode. Protocol-only wildcards such as `https://*` and global `"*"` remain invalid at match time even if they are structurally valid in general origin validation.
- **Domain-only checks**: `matchesDomainList` (schemes are not allowed)

Example:

```typescript
for (const e of allowedOrigins) {
  const v = validateConfigEntry(e, 'origin', { allowGlobalWildcard: false });
  if (!v.valid) throw new Error(`Invalid origin: ${e} (${v.info})`);
}

const ok = matchesOriginList(
  req.headers.get('Origin') ?? undefined,
  allowedOrigins,
);
```

## Wildcard Semantics

- `*` matches exactly one label
- `**` matches one-or-more labels when leftmost. In an interior position such as `a.**.example.com`, it matches zero-or-more labels. For example: `**.example.com` matches `api.example.com` but not `example.com` (1+ labels required), while `a.**.example.com` matches both `a.example.com` and `a.b.c.example.com` (0+ labels)
- Multi-label patterns like `*.*.example.com` are supported and must match the exact number of wildcarded labels
- Partial-label wildcards are not allowed. A label may be `*` or `**` only, patterns like `ex*.demo.com`, `*ample.demo.com`, `a*b.demo.com`, `foo*bar.demo.com` are rejected.
- Apex domains never match non-global wildcard patterns. List apex explicitly. The global `*` is an exception and does match apex domains.
- Origins:
  - `*` matches any valid HTTP(S) origin: one `normalizeOrigin` reads. A host with a hyphen at a label's edge (`https://-edge.example.com`), which the URL parser accepts, is no valid origin here (`normalizeOrigin` returns `''`), so no origin entry matches it, `*` included - where `matchesHostFilter`'s `*` matches the hostname
  - `https://*` or `http://*` matches any valid origin with that scheme
  - `https://*.example.com` matches direct subdomains over HTTPS only

## Security Hardening

- Rejects partial-label wildcards (e.g., `ex*.example.com`)
- Rejects invalid characters in patterns: ports, paths, fragments, brackets, userinfo, backslashes
- PSL/IP tail guard: disallows patterns like `*.com` or `**.co.uk`, and forbids wildcarding around IPs
- Wildcard tails are guarded consistently: ICANN public suffixes and the recognized pseudo-TLDs (`localhost`, `local`, `test`, `internal` - this is the complete set) are rejected for patterns like `*.suffix`
- A tail under a Public Suffix List wildcard rule is refused too: `*.kawasaki.jp` and `*.sch.uk` are rules that make every label beneath the tail a public suffix, so `*.kawasaki.jp` would match the suffix `foo.kawasaki.jp` and the apex `city.kawasaki.jp`
- A pattern whose tail has a public suffix listed beneath it matches no host under that suffix: `*.hedmark.no` is valid and matches `api.hedmark.no`, but not the suffix `os.hedmark.no`, and `**.hedmark.no` does not match `evil.os.hedmark.no`, which another registrant holds
- Only the ICANN section of the Public Suffix List guards a tail. A private suffix - `github.io`, `vercel.app`, `s3.amazonaws.com` - is an ordinary domain here, so `*.github.io` is valid and matches every tenant's site, `matchesCORSCredentialsList` with `allowWildcardSubdomains` included. Name the tenant (`*.mine.github.io`) unless every tenant is meant
- The Public Suffix List ships compiled into the `tldts` peer dependency and is looked up offline - nothing is downloaded at runtime - so these guards use a snapshot frozen at the installed `tldts` version. A suffix added to the list later is guarded once `tldts` is upgraded within its supported range
- Unicode dot normalization (`．。｡` → `.`) to avoid bypasses
- Step limits and label count caps to avoid pathological inputs
- Credentials helpers: exact-only and wildcard-enabled variants

## API

### normalizeDomain

Normalizes a domain/hostname for consistent comparison. Handles trimming spaces, tabs, CRs and LFs, lowercase, a single trailing-dot FQDN form, NFC normalization, and punycode conversion for IDN safety. Returns the canonical host form without a trailing dot. Returns `""` on invalid input, including repeated trailing dots such as `example.com..` and other whitespace left at an end (a no-break space picked up from pasted config). Strips IPv6 brackets. If you start with a full URL, parse it first and pass `url.hostname`.

```typescript
normalizeDomain('Example.COM.'); // 'example.com'
normalizeDomain('  api.test  '); // 'api.test'
normalizeDomain('münchen.de'); // 'xn--mnchen-3ya.de'
normalizeDomain('[::1]'); // '::1' (brackets stripped)
normalizeDomain('0x7f.0.0.1'); // '127.0.0.1'
normalizeDomain('example.com..'); // ''
normalizeDomain('example.com\u00A0'); // '' (a no-break space is not trimmed)
```

### safeParseURL

Safely parses a URL string and returns `URL | null` instead of throwing. Useful when your caller may have a full URL and you want to derive `url.origin` or `url.hostname` before using the other helpers.

```typescript
const url = safeParseURL('https://api.example.com/path?x=1');
url?.origin; // 'https://api.example.com'
url?.hostname; // 'api.example.com'

safeParseURL('not-a-url'); // null
```

### normalizeOrigin

Normalizes a bare origin for consistent comparison. Returns the canonical origin form with a normalized hostname (keeping one trailing dot, as browsers do: `https://example.com.` is another origin than `https://example.com`), lowercase scheme, no trailing slash, and default ports removed for every special scheme (80 for `http` and `ws`, 443 for `https` and `wss`, 21 for `ftp`). A non-special scheme's host (`chrome-extension://123`) is kept opaque, as the URL parser keeps it: never read as an IPv4 address, its Unicode dots not folded, and not held to the public-suffix rule, so an exact extension origin can be allowlisted. Its case is kept, so `foo://API.Example` and `foo://api.example` are different origins. An IPv6 literal (`foo://[::1]`) is read as one for every scheme. Returns `""` on invalid input or failed hostname normalization. Preserves the literal `"null"` origin. Like `normalizeDomain()`, it accepts only the canonical bare form plus one optional trailing separator: a single trailing `/` is normalized away, but repeated trailing slashes are rejected.

```typescript
normalizeOrigin('HTTPS://Example.COM:443/'); // 'https://example.com'
normalizeOrigin('https://example.com//'); // ''
normalizeOrigin('http://example.com:80'); // 'http://example.com'
normalizeOrigin('https://example.com:8080'); // 'https://example.com:8080'
normalizeOrigin('https://example.com:'); // ''
```

### parseHostHeader

Parses an HTTP `Host` header into `{ domain, port }`. Surrounding spaces, tabs, CRs and LFs are trimmed before parsing, and IPv6 brackets are stripped from the returned `domain`. Returns `{ domain: '', port: '' }` on malformed input, including empty or whitespace-only values, a value with other whitespace at an end (a no-break space), invalid port strings (non-numeric or outside 0–65535), and bracketed IPv6 addresses that fail validation. The `port` is read as the URL parser reads one: an empty port (`example.com:`) is no port, and leading zeros are dropped (`example.com:00080` gives `'80'`). The returned `domain` is not normalized. Pass it to `normalizeDomain()` before comparison. See [Parsing Host headers](#parsing-host-headers) for full details.

```typescript
parseHostHeader('example.com:8080'); // { domain: 'example.com', port: '8080' }
parseHostHeader('[::1]:443'); // { domain: '::1', port: '443' }
```

### matchesWildcardDomain

Matches a domain/hostname against a single wildcard pattern. Apex domains never match non-global wildcard patterns. List them explicitly. The global `*` is an exception and matches any valid domain including apex. The domain and pattern are trimmed of spaces, tabs, CRs and LFs. If either still has whitespace at an end (such as a no-break space), it matches nothing. If you start with a full URL, parse it first and pass `url.hostname`.

```typescript
matchesWildcardDomain('api.example.com', '*.example.com'); // true
matchesWildcardDomain('deep.api.example.com', '*.example.com'); // false
matchesWildcardDomain('deep.api.example.com', '**.example.com'); // true
matchesWildcardDomain('example.com', '*.example.com'); // false (apex)
```

### matchesWildcardOrigin

Matches a bare origin against a single wildcard pattern. Supports protocol-specific wildcards. A host's trailing dot is part of the origin, as browsers read it: a host wildcard matches a dotted origin (`https://a.example.com.`) only when it ends with the dot too (`*.example.com.`), and `*` and `https://*` match either.

- The `origin` input must be an origin string, not a full URL. Valid examples: `https://api.example.com`, `http://localhost:3000`, `https://[::1]`, `https://api.example.com/` (trailing slash accepted) Invalid examples: `https://api.example.com/path`, `https://api.example.com?x=1`, `https://user@example.com`, `https://example.com:`
- A bare domain pattern like `*.example.com` or `**.example.com` matches an `http` or `https` origin, either scheme, and ignores the origin port. No wildcard matches an origin of another scheme.
- A protocol-specific pattern like `https://*.example.com` or `https://*` requires that exact scheme.
- Wildcard patterns do not include ports. If you need an exact port match, use `matchesOriginList` or `matchesCORSCredentialsList` with exact origins instead.
- The `"null"` origin is never matched by wildcard patterns. Include `"null"` explicitly in list helpers if needed.

```typescript
matchesWildcardOrigin('https://api.example.com', 'https://*.example.com'); // true
matchesWildcardOrigin('http://api.example.com', 'https://*.example.com'); // false (protocol)
matchesWildcardOrigin('https://api.example.com:8443', '*.example.com'); // true (port ignored for wildcard match)
matchesWildcardOrigin('https://api.example.com/path', '*.example.com'); // false (full URL, not an origin)
matchesWildcardOrigin('https://example.com', '*'); // true
```

### matchesDomainList

Checks if a domain/hostname matches any entry in a list. Throws if any entry looks like an origin URL (starts with a scheme followed by `://`). Pre-validate entries with `validateConfigEntry(..., 'domain')`. Empty or invalid domain inputs return `false` without throwing. The domain input and each entry are trimmed of spaces, tabs, CRs and LFs. A domain input with other whitespace left at an end (a no-break space) matches nothing, and such an entry is skipped. If you start with a full URL, parse it first and pass `url.hostname`.

Exact entries are normalized before comparison, including canonical IP literal handling as the URL parser reads a host (for example, `0x7f.0.0.1` and `2130706433` match `127.0.0.1`).

- **Only a bare address is an IP literal.** `127.0.0.1:8080`, `[::1]:8080`, `x@127.0.0.1` or `127.0.0.1/path` normalizes to `""` and matches nothing, as `example.com:8080` does.
- **Public suffixes never match.** Exact entries that equal a public suffix such as `com` or `co.uk` are never matched. Internal pseudo-TLDs such as `localhost`, `local`, `test`, and `internal` are handled separately and may be valid exact entries.
- **`"*"` matches any valid domain.** Reject it at config time with `validateConfigEntry(..., 'domain', { allowGlobalWildcard: false })` if undesired.

**Numeric hosts in `validateConfigEntry`.** A domain or origin host whose last label is a number is read as the URL parser reads it - as IPv4:

- One it reads differently from what is written is accepted with an `info` naming the address it is read as: `192.168.001.010` is the octal `192.168.1.8`, `10.1` is `10.0.0.1`, `0x7f.1` and `2130706433` are `127.0.0.1`, and fullwidth digits are read as ASCII ones.
- One it cannot read at all (`192.168.1.08`, `999.999.999.999`, `a.2.3.4`) is refused, and normalizes to `""` so it matches nothing.
- The URL parser itself is asked, so IDNA-mapped digits are read as it reads them, and in a domain entry so are percent-encoded ones (`127.0.0.%31`). An origin entry with a percent-encoded host is refused, as `normalizeOrigin` refuses it.
- IPv6 spellings of the same address, upper or lower case, are not flagged.

The literal string `"null"` is origin-only. It has no special meaning in domain matching and is never matched by `matchesDomainList`, whether passed as the domain input or included in the allowlist.

```typescript
matchesDomainList('api.example.com', ['*.example.com', 'other.com']); // true
matchesDomainList('test.com', ['*.example.com', 'other.com']); // false
```

### matchesOriginList

Checks if an origin matches any entry in a list. The runtime `origin` input must be an origin string, not a full URL. A host's trailing dot is part of the origin, as browsers read it: `https://example.com.` matches an `https://example.com.` or `example.com.` entry, and not `https://example.com` or `example.com`. An IPv4 address is the exception: the URL parser drops its dot, so `127.0.0.1.` is `127.0.0.1`. A host wildcard matches a dotted origin only when it ends with the dot too (`https://*.example.com.`). The patterns `*` and `https://*` match with or without the dot. The literal browser `Origin` header value `null` must be listed explicitly as the exact string `"null"` to be matched. Allowlist entries may be exact bare origins or bare domains. Exact origins may use non-HTTP(S) schemes and are matched exactly, although wildcard origin matching remains HTTP(S)-only. Full URL inputs with userinfo, paths other than trailing slashes, queries, and fragments are rejected instead of being normalized. Default: `{ treatNoOriginAsAllowed: false }`.

`treatNoOriginAsAllowed: true` only takes effect when `"*"` is also present in the allowlist. It does not unconditionally allow no-origin requests. With any other allowlist, a missing `Origin` header always returns `false`.

Invalid inputs are handled internally. Callers do not need to wrap this helper in `try/catch`. Malformed origin strings simply return `false`.

Allowlist entries are trimmed of spaces, tabs, CRs and LFs, and blank ones are ignored. An entry with other whitespace left at an end - a no-break space picked up from pasted config - never matches, and `validateConfigEntry` refuses it. Nor does an exact-origin entry with a tab, CR or LF left inside it (`https://exa\tmple.com`), which `validateConfigEntry` refuses too, though the URL parser would delete them.

- Exact origin entries may include a port: `https://example.com:8443`
- Exact origin and bare-domain entries are normalized before comparison, including canonical IP literal handling
- Exact origin or bare-domain entries that equal a public suffix such as `com` or `co.uk` are never matched for a special scheme's origin. An opaque host (`foo://com`) is not a domain, and matches as written (see `normalizeOrigin`). Internal pseudo-TLDs such as `localhost`, `local`, `test`, and `internal` are handled separately and may be valid exact entries
- Bare-domain entries such as `example.com` match an `http` or `https` origin of that hostname, either scheme and any port, as a host wildcard does. An origin of another scheme (`ftp://example.com`, `myapp://example.com`) needs an exact origin entry: an iOS Capacitor app sends `capacitor://localhost`, so `['localhost', 'capacitor://localhost']` allows both it and `http(s)://localhost` on any port
- Wildcard entries may be:
  - host-only patterns such as `*.example.com` or `**.example.com`
  - protocol wildcards such as `https://*`
  - protocol + host wildcards such as `https://*.example.com`
- Wildcard entries do not match on port. Exact entries do.
- Origin matchers accept a bare origin or that same origin with a single trailing `/`, consistent with `normalizeOrigin`
- If you have a full URL, parse it first and pass `url.origin`.

```typescript
matchesOriginList('https://api.example.com', ['https://*.example.com']); // true
matchesOriginList('https://api.example.com:8443', [
  'https://api.example.com:8443',
]); // true
matchesOriginList('https://example.com', ['example.com']); // true
matchesOriginList(undefined, ['*'], { treatNoOriginAsAllowed: true }); // true
```

### matchesCORSCredentialsList

Credentials-safe origin matching. Exact-only by default, with optional subdomain wildcards. The runtime `origin` input must be an origin string, not a full URL. A host's trailing dot is part of the origin, as `matchesOriginList` reads it: `https://example.com.` matches only an entry with the dot. Malformed origins and malformed exact allowlist entries are rejected rather than compared via the invalid-input sentinel. Allowlist entries may be exact bare origins or bare domains. Bare-domain entries match an `http` or `https` origin of that hostname, either scheme and any port, so use exact origins like `https://example.com` when the scheme or port must be restricted further, and to allow an origin of another scheme. Exact origins may use non-HTTP(S) schemes and are matched exactly, but wildcard matching in credentials mode is limited to host subdomain patterns only. Protocol-only wildcards such as `https://*` and global `"*"` are never honored here. Full URL inputs with userinfo, paths other than trailing slashes, queries, or fragments are rejected. A missing or empty origin always returns `false`, and there is no `treatNoOriginAsAllowed` option in credentials mode. The literal string `"null"` may be included explicitly in the allowlist to match sandbox/file/data origins that emit a `null` Origin header.

Invalid inputs are handled internally. Callers do not need to wrap this helper in `try/catch`. Malformed origin strings simply return `false`.

Allowlist entries are trimmed of spaces, tabs, CRs and LFs, and blank ones are ignored. An entry with other whitespace left at an end - a no-break space picked up from pasted config - never matches, and `validateConfigEntry` refuses it. Nor does an exact-origin entry with a tab, CR or LF left inside it (`https://exa\tmple.com`), which `validateConfigEntry` refuses too, though the URL parser would delete them.

Exact origin and bare-domain entries are normalized before comparison, including canonical IP literal handling. Exact origin or bare-domain entries that equal a public suffix such as `com` or `co.uk` are never matched for a special scheme's origin. An opaque host (`foo://com`) matches as written. Internal pseudo-TLDs such as `localhost`, `local`, `test`, and `internal` are handled separately and may be valid exact entries.

```typescript
// Exact match only (default)
matchesCORSCredentialsList('https://example.com', ['https://example.com']); // true
matchesCORSCredentialsList('https://example.com', ['example.com']); // true

// With subdomain wildcards
matchesCORSCredentialsList(
  'https://api.example.com',
  ['https://*.example.com'],
  { allowWildcardSubdomains: true },
); // true

// Matching "null" origin explicitly
matchesCORSCredentialsList('null', ['null']); // true
```

### matchesHostFilter

Checks whether a hostname matches any pattern in a host filter: a list that picks which of your own requests or hosts something applies to - a proxy bypass list, a routing rule, the HTTP client's interceptor and observer `hosts` filters, which match by this same rule - rather than one that decides whom to trust. Pass a URL's `hostname`.

```typescript
matchesHostFilter('api.internal', ['*.internal']); // true
matchesHostFilter('example.com', ['*.com']); // true
matchesHostFilter('a.example.com', ['*.com']); // false: one label only; '**.com' for any depth
matchesHostFilter('evil.os.hedmark.no', ['**.hedmark.no']); // false: another registrant's
matchesHostFilter('10.0.0.1', ['*']); // true
```

It reads patterns as `matchesDomainList` does - exact names after normalization, `*.` one label, `**.` any depth, neither the tail itself - with three differences:

- A wildcard whose tail is a public suffix or internal pseudo-TLD (`*.internal`, `*.com`, `**.co.uk`) matches the hosts it names, where `matchesDomainList` refuses it. A host under an ICANN public suffix that lies beneath the tail is still never matched: it belongs to another registrant. So scope a credential to such a pattern only if every host under it should get the credential.
- `*` alone matches any non-empty hostname, one the normalizer cannot read included. A host with a hyphen at a label's edge (`-edge.example.com`), which the URL parser produces, is matched by an exact entry for it, written as the URL parser writes it (`xn----rga.example.com`, not `-ñ.example.com`), and by a wildcard such as `*.example.com`. A wildcard's own fixed labels are read by the domain matcher, so one with such a label (`*.-edge.example.com`) is refused. The pattern `**.example.com` reaches the hosts beneath it.
- An entry [`validateHostFilterEntry`](#validatehostfilterentry) refuses (`*.*`, a wildcard around an IP or numeric tail or over a Public Suffix List wildcard rule, a scheme or port, whitespace other than spaces, tabs, CRs and LFs at an end) matches nothing rather than throwing. Check entries with it at startup.

A list that is not an array of strings throws a `TypeError`. A `hostname` that is not a string matches nothing. The patterns are read once per list and read again only when the list changes.

### validateHostFilterEntry

Checks whether a host filter entry can match any host by [`matchesHostFilter`](#matcheshostfilter)'s rules - the check the HTTP client runs on a `hosts` filter's entries when an interceptor or observer is added. Returns `{ valid: true }`, or `{ valid: false, info }`, where `info` says why, phrased to follow the entry (`` `'${entry}' ${info}` ``).

```typescript
validateHostFilterEntry('*.internal'); // { valid: true }
validateHostFilterEntry('api.test:8080');
// { valid: false, info: 'has a port; give the hostname alone' }
validateHostFilterEntry('*.kawasaki.jp');
// { valid: false, info: 'can never match (wildcard tail is under a public suffix wildcard rule, ...)' }
```

It refuses entries with a scheme, path or port. It also refuses an exact name the matcher cannot read or that the URL parser reads as another hostname (the one the request will use). A wildcard is refused if `validateConfigEntry(entry, 'domain', { allowSuffixTails: true })` refuses it, if it is `*.` (a template whose domain is unset), or if its hosts would be IP addresses. Entries with leading or trailing whitespace other than spaces, tabs, CRs and LFs are also refused. A wildcard over a Public Suffix List wildcard rule (`*.kawasaki.jp`, `**.ck`) is refused because every label beneath its tail is a public suffix, another registrant's, so it would match only the rule's exceptions.

### validateConfigEntry

Validates a domain or origin config entry and returns a result object for any entry. Only a misconfigured context or option causes a `TypeError` (see below). Exact origins may include an explicit port, but it must be in the range `0-65535`. See [Configuration & validation](#configuration--validation) for usage guidance.

For exact origins with bracketed hosts, the bracket contents must be a valid IPv6 literal.

An entry is trimmed of spaces, tabs, CRs and LFs, as the matchers trim it. One with other whitespace left at an end - a no-break space picked up from pasted config - is invalid, since no matcher matches it.

```typescript
validateConfigEntry('*.example.com', 'domain');
// { valid: true, wildcardKind: 'subdomain' }

validateConfigEntry('*.com', 'domain');
// { valid: false, info: '...public suffix...', wildcardKind: 'none' }
```

Options: `{ allowGlobalWildcard?: boolean; allowProtocolWildcard?: boolean; allowSuffixTails?: boolean }`. Defaults: `allowGlobalWildcard: false`, `allowProtocolWildcard: true`, `allowSuffixTails: false`.

`allowSuffixTails` accepts a wildcard whose tail is a public suffix or an internal pseudo-TLD (`*.com`, `**.co.uk`, `*.internal`, `*.localhost`), which is refused by default. A tail under a Public Suffix List wildcard rule (`*.kawasaki.jp`) is refused either way. It is for a list that picks which hosts something applies to rather than one that grants them trust: [`validateHostFilterEntry`](#validatehostfilterentry) checks a wildcard with it. The other matchers in this module still refuse such a tail, so leave it off when validating entries for them.

```typescript
validateConfigEntry('*.internal', 'domain', { allowSuffixTails: true });
// { valid: true, wildcardKind: 'subdomain' }
```

`allowProtocolWildcard` applies only to the protocol-only wildcard forms `http://*` and `https://*`. It does not disable scheme-qualified host wildcards such as `https://*.example.com` or `https://**.example.com`.

### isIPAddress

Returns `true` for IPv4 or IPv6 strings. Accepts bracketed IPv6.

```typescript
isIPAddress('192.168.1.1'); // true
isIPAddress('::1'); // true
isIPAddress('[::1]'); // true
isIPAddress('example.com'); // false
```

### isIPv4

Returns `true` if the string is a valid IPv4 address in dotted decimal. An octet with a leading zero is refused, as Node's `net.isIPv4` refuses it: a URL reads `010` as octal, so `010.0.0.1` names `8.0.0.1`.

```typescript
isIPv4('192.168.1.1'); // true
isIPv4('255.255.255.255'); // true
isIPv4('010.0.0.1'); // false
isIPv4('::1'); // false
isIPv4('example.com'); // false
```

### isIPv6

Returns `true` if the string is a valid IPv6 address. Accepts bracketed form, but rejects zone IDs to keep behavior portable across runtimes.

```typescript
isIPv6('::1'); // true
isIPv6('[::1]'); // true
isIPv6('fe80::1%25eth0'); // false
isIPv6('192.168.1.1'); // false
```

### canonicalizeBracketedIPv6Content

Canonicalizes an IPv6 address string (without brackets) using the platform URL parser so the result matches WHATWG URL origin semantics. This lowercases the address and compresses equivalent spellings to a single canonical form.

```typescript
canonicalizeBracketedIPv6Content('FE80::1'); // 'fe80::1'
canonicalizeBracketedIPv6Content('2001:0db8:0:0:0:0:0:1'); // '2001:db8::1'
canonicalizeBracketedIPv6Content('::ffff:192.0.2.128'); // '::ffff:c000:280'
```

### checkDNSLength

Validates DNS length constraints for a hostname. Non-throwing. Assumes ASCII input (post-punycode processing).

- Each label must be ≤ 63 octets
- Total name must be ≤ 253 characters, a trailing dot aside (255 octets on the wire, counting each label's length octet and the root)
- Maximum 127 labels (128+ is rejected). A trailing dot's empty label does not count. Within 253 characters a name has at most 127 labels anyway, so the length limit is the one that decides

```typescript
checkDNSLength('example.com'); // true
checkDNSLength('a'.repeat(64) + '.com'); // false (label > 63)
checkDNSLength('x.'.repeat(126) + 'com'); // false (127 labels, but 255 characters > 253)
```

### getDomain

Returns the registrable domain (e.g. `example.com` from a subdomain). Re-exported from [`tldts`](https://github.com/remusao/tldts), which is a required peer dependency - installed for you by npm, pnpm and Bun, and `yarn add tldts` on Yarn Berry.

```typescript
getDomain('api.example.com'); // 'example.com'
getDomain('deep.sub.example.co.uk'); // 'example.co.uk'
getDomain('example.com'); // 'example.com'
getDomain('localhost'); // null
```

### getSubdomain

Returns the subdomain portion of a hostname. Re-exported from [`tldts`](https://github.com/remusao/tldts), which is a required peer dependency - installed for you by npm, pnpm and Bun, and `yarn add tldts` on Yarn Berry.

```typescript
getSubdomain('api.example.com'); // 'api'
getSubdomain('deep.sub.example.co.uk'); // 'deep.sub'
getSubdomain('example.com'); // ''
getSubdomain('localhost'); // null
```

### isApexDomain

Returns `true` if a domain/hostname is an apex (registrable) domain with no subdomain. Uses `tldts` to correctly handle multi-part TLDs like `.co.uk` and `.com.au`. Internal pseudo-TLDs (`localhost`, `local`, `test`, `internal`) are treated as apex by definition. A single label under a pseudo-TLD (e.g. `foo.local`, `myapp.test`, `api.internal`) is also considered apex. Returns `false` for IPs, bare public TLDs, any input that `tldts` cannot resolve to a registrable domain, and any input `normalizeDomain` refuses (it reads its input through `normalizeDomain`), including one with whitespace other than spaces, tabs, CRs and LFs at an end.

```typescript
isApexDomain('example.com'); // true
isApexDomain('example.co.uk'); // true
isApexDomain('localhost'); // true (pseudo-TLD)
isApexDomain('foo.local'); // true (apex under .local pseudo-TLD)
isApexDomain('myapp.test'); // true (apex under .test pseudo-TLD)
isApexDomain('www.example.com'); // false (subdomain)
isApexDomain('api.example.com'); // false (subdomain)
isApexDomain('bar.foo.local'); // false (subdomain under foo.local)
isApexDomain('sub.localhost'); // false (localhost is a hostname, not a TLD suffix)
isApexDomain('192.168.1.1'); // false (IP)
isApexDomain('example.com\u00A0'); // false (a no-break space is not trimmed)
```

### Types

- `ParsedHost`: `{ domain: string; port: string }`, result of `parseHostHeader`
- `WildcardKind`: `'none' | 'global' | 'protocol' | 'subdomain'`, returned by `validateConfigEntry`
- `ValidationResult`: `{ valid: boolean; info?: string; wildcardKind: WildcardKind }`, returned by `validateConfigEntry`

## Parsing Host Headers

Use `parseHostHeader` to safely parse HTTP Host headers into domain and port components:

```typescript
import { parseHostHeader, normalizeDomain } from 'lifecycleion/domain-utils';

const host = request.headers.host || '';
const { domain, port } = parseHostHeader(host);

// domain has brackets stripped for normalization:
// "[::1]:8080" → domain: "::1", port: "8080"
// "example.com:443" → domain: "example.com", port: "443"

// Check for malformed input
if (!domain) {
  // Malformed Host header - reject or handle appropriately
  return reply.code(400).send({ error: 'Invalid Host header' });
}

const normalized = normalizeDomain(domain);
```

**Handles:**

- Regular hostnames with optional ports: `example.com`, `example.com:8080`
- IPv6 with brackets: `[::1]`, `[::1]:8080`, `[2001:db8::1]:443`
- IPv4 addresses: `127.0.0.1`, `192.168.1.1:3000`

**Strict validation:** For bracketed IPv6, only allows empty or `:port` after closing bracket. Malformed input like `[::1]garbage`, `[::1][::2]`, or `[::1` returns `{ domain: '', port: '' }`.

The returned `domain` has brackets stripped so it can be passed directly to `normalizeDomain()` or `matchesDomainList()`.

## Configuration & Validation

- Validate configuration at startup with `validateConfigEntry` and reject misconfigurations early.
- Prefer exact matches for credentials, enable wildcard credentials only when subdomains are strictly required and after validation.
- For hot paths, pre-normalize/validate allowlists once and reuse them.

### Validate at Startup

Validate every allowlist entry (domain/origin) at startup with `validateConfigEntry`. This ensures each entry is structurally safe before you pass it to matchers at runtime. Structural validity does not imply every matcher will honor every valid pattern: for example, credentials matching ignores protocol-only wildcards such as `https://*` and global `"*"`.

```typescript
for (const entry of allowedOrigins) {
  const v = validateConfigEntry(entry, 'origin', {
    allowGlobalWildcard: false,
  });

  if (!v.valid) throw new Error(`Invalid origin: ${entry} (${v.info})`);
}
```

Domain list example (reject origin-style entries early):

```typescript
for (const entry of allowedDomains) {
  const v = validateConfigEntry(entry, 'domain');
  if (!v.valid) throw new Error(`Invalid domain: ${entry} (${v.info})`);
}
```

Inputs: a single entry (domain, domain pattern, origin, or protocol wildcard)

Outputs: `{ valid, info?, wildcardKind }`, where `wildcardKind` is `"none" | "global" | "protocol" | "subdomain"` and `info` may include hints (for example, when an exact origin uses a non-HTTP(S) scheme).

For exact origins, the scheme must be syntactically valid and any explicit port must be numeric. Exact origins with non-HTTP(S) schemes are structurally valid and may return an informational hint because wildcard matching is CORS-oriented. A single trailing slash on an exact origin is accepted and normalized at runtime, so entries like `https://example.com/` remain valid, but paths other than that bare-origin form are rejected. Wildcard origin patterns are restricted to `http` and `https`. Entries like `1http://example.com`, `://example.com`, `https://example.com/path`, `https://example.com//`, `https://example.com:abc`, or `https://[::1]:abc` are rejected at validation time. Ports must also be in the valid URL range `0-65535`. Entries like `https://example.com:65536` are rejected. Wildcard patterns are also rejected when they exceed the runtime label-processing cap. The literal string `"null"` is valid only in origin context, where it represents the browser `Origin: null` value. In domain context, `"null"` is invalid:

```typescript
validateConfigEntry('null', 'domain');
// { valid: false, info: '"null" is not a valid domain entry', wildcardKind: 'none' }

validateConfigEntry('null', 'origin');
// { valid: true, wildcardKind: 'none' }
```

## End-to-End Example

```typescript
import {
  matchesOriginList,
  validateConfigEntry,
} from 'lifecycleion/domain-utils';

const allowed = ['https://*.example.com', 'https://partner.io', '*']; // example

// Validate at config time
for (const entry of allowed) {
  const v = validateConfigEntry(entry, 'origin', { allowGlobalWildcard: true });
  if (!v.valid) throw new Error(`Invalid origin entry: ${entry} (${v.info})`);
}

// At runtime
const ok = matchesOriginList(
  request.headers.get('Origin') ?? undefined,
  allowed,
  {
    treatNoOriginAsAllowed: false,
  },
);
```

## Recommended Defaults

### Quick Rules

- Domain vs Origin contexts differ: origins may include protocol wildcards, domains may not.
- `matchesDomainList` allows `"*"` as match-all. If undesired, reject it at config time with `validateConfigEntry`.
- `normalizeOrigin` returns `""` on invalid URLs or failed hostname normalization, the literal `"null"` is preserved.
- `normalizeOrigin` also rejects malformed bare origins with an empty port, such as `https://example.com:`.
- In origin lists, `"null"` never matches wildcards. Include `"null"` explicitly if you want to allow it.
- `normalizeDomain` returns `""` on invalid input, strips IPv6 brackets (e.g., `[::1]` → `::1`), and canonicalizes IP literals to WHATWG URL form (for example, `0x7f.0.0.1` → `127.0.0.1`).
- Protocol-only wildcards (e.g., `https://*`) are allowed by default in validation and respected by origin matching.
- In domain context, entries with `://` are invalid, the validator returns info `"protocols are not allowed in domain context"`.

### Behavior Notes

- Domain-only checks (`matchesDomainList`) reject origin-style entries (anything with `://`) by throwing. Use `matchesOriginList` for origin-style matching.
- Origin matching:
  - `matchesWildcardOrigin` and `matchesOriginList` expect a bare origin, not a full URL with path/query/fragment/userinfo.
  - A single trailing `/` is accepted as a bare-origin form, but repeated trailing slashes and other paths are rejected.
  - Empty-port origins such as `https://example.com:` are treated as malformed and rejected.
  - `matchesCORSCredentialsList` also expects a bare origin, not a full URL.
  - If you start with a full URL, pass `new URL(url).origin` to origin helpers and `new URL(url).hostname` to domain helpers.
  - Exact non-HTTP(S) origins such as `ftp://example.com` are allowed and matched exactly by the list helpers. This is separate from wildcard matching.
  - Domain wildcard patterns (e.g., `*.example.com`, `**.example.com`) and bare-domain entries (`example.com`) match `http` and `https` origins alike, and no other scheme.
  - Wildcard origin matching is HTTP(S)-only. Protocol wildcards (e.g., `https://*`) and protocol + host wildcards (e.g., `https://*.example.com`) match only that scheme.
  - Wildcard origin matching ignores ports. Use exact origins when the port matters.
  - The literal string `"null"` is never matched by wildcard patterns. If you intend to allow it, include `"null"` explicitly in the allowlist.
  - Allowlist entries and patterns are trimmed of spaces, tabs, CRs and LFs only. Blank entries are ignored, and one with other whitespace left at an end (a no-break space, an em space) never matches and is invalid to `validateConfigEntry`.
- A domain, origin or `Host` value must be a string. An absent request header reads as `undefined`, and arrays and `String` objects are invalid too. These cases get the same result as any other invalid input: `''` from the normalizers, `{ domain: '', port: '' }` from `parseHostHeader`, `false` from the matchers and the IP and DNS-length checks, and an invalid result from `validateConfigEntry`. A pattern that is not a string, or an allowlist that is not an array of strings (a comma-separated string read from the environment), is a configuration mistake, and the function throws a `TypeError` naming it, whether or not there is a domain or origin to match. So do options that are not an object or hold a field the function does not take (`allowWildcardSubdomain`), with `null` read as no options, a `validateConfigEntry` option that is not a boolean (one set to `null` or `undefined` takes its default), and a `validateConfigEntry` context other than `'domain'` or `'origin'`.
- Credentials: prefer exact-only matching. Enable wildcard subdomains for credentials only when necessary and after pre-validation.
- IPv6 zone IDs are intentionally rejected. Plain IPv6 literals such as `"::1"` and `"[2001:db8::1]"` remain supported.

### Defaults by Function

- `validateConfigEntry(entry, "domain")`
  - Default: `allowGlobalWildcard: false`. Validate concrete domains and wildcard patterns only.

- `validateConfigEntry(entry, "origin", { allowGlobalWildcard, allowProtocolWildcard })`
  - Recommended: `{ allowGlobalWildcard: false, allowProtocolWildcard: true }`. Set `allowProtocolWildcard: false` to reject only the protocol-only wildcard forms `http://*` and `https://*`.
  - Exact origins and bare domains are validated, origins must not include path/query/fragment/userinfo, bracketed IPv6 is supported.

- `matchesDomainList(domain, allowedDomains)`
  - Domains only (no schemes). Throws if any entry looks like an origin URL (a scheme followed by `://`), whether or not there is a domain to match.
  - If you do not want `"*"` to match all, pre-validate and reject it.

- `matchesOriginList(origin, allowedOrigins, { treatNoOriginAsAllowed })`
  - Default: `{ treatNoOriginAsAllowed: false }`.
  - `"*"` matches any valid HTTP(S) origin (not one whose host has a hyphen at a label's edge, which `normalizeOrigin` refuses). `"null"` must be explicitly listed.

- `matchesCORSCredentialsList(origin, allowedOrigins, { allowWildcardSubdomains })`
  - Default: exact-only. When `allowWildcardSubdomains: true`, host subdomain wildcards are honored (e.g., `https://*.example.com`). Protocol-only wildcards like `https://*` and global `"*"` are still rejected. Always pre-validate entries.

### Global Wildcard and Credentials

- Public, non-credential CORS: you may intentionally allow all origins by validating with `{ allowGlobalWildcard: true }` and including `"*"` in the allowlist.
- Credentialed CORS: do not use `"*"`. Browsers reject `Access-Control-Allow-Origin: *` when credentials are involved. Prefer exact origins, or enable subdomain wildcards with care and pre-validation.

### Operational Guidance

- No-Origin requests: keep `treatNoOriginAsAllowed: false` unless explicitly required.
- Pre-validation: run `validateConfigEntry` on every entry at startup, fail fast on PSL/IP tails, partial-label wildcards, and URL-ish characters.

## Choose the Right Helper

- **CORS allowlist (non-credentials)**: `matchesOriginList(origin, allowedOrigins)`
  - Supports exact and wildcard origins (including protocol wildcards)
  - Validate at startup with `validateConfigEntry(..., "origin")`
- **CORS with credentials (strict)**: `matchesCORSCredentialsList(origin, allowedOrigins)`
  - Exact matches only, safest for cookies/authorization
- **CORS with credentials (needs subdomains)**: `matchesCORSCredentialsList(origin, allowedOrigins, { allowWildcardSubdomains: true })`
  - Allows wildcards like `https://*.example.com` and multi-label patterns as specified, pre-validate with `validateConfigEntry`
- **Domain-only checks (no scheme)**: `matchesDomainList(domain, allowedDomains)`
  - Rejects origin-style entries, pre-validate with `validateConfigEntry(..., "domain")`
- **Which of your own requests or hosts something applies to (routing, not trust)**: `matchesHostFilter(hostname, patterns)`
  - Matches a suffix tail such as `*.internal`, pre-validate with `validateHostFilterEntry`
- **Low-level checks**: `matchesWildcardDomain`, `matchesWildcardOrigin`
  - For custom logic, prefer list helpers for most cases

## Common Recipes

Allow HTTPS subdomains, include the apex, and one exact partner origin, disallow global wildcard:

```typescript
const allowed = [
  'https://example.com', // apex must be listed explicitly
  'https://*.example.com', // direct subdomains only
  'https://partner.io',
]; // no "*"

for (const e of allowed) {
  const v = validateConfigEntry(e, 'origin', { allowGlobalWildcard: false });
  if (!v.valid) throw new Error(`Invalid: ${e} (${v.info})`);
}

const ok = matchesOriginList(req.headers.get('Origin') ?? undefined, allowed);
```

Credentials (exact only):

```typescript
const allowedCreds = [
  'https://admin.example.com',
  'https://console.example.com',
];

for (const e of allowedCreds) {
  const v = validateConfigEntry(e, 'origin');
  if (!v.valid) throw new Error(`Invalid: ${e} (${v.info})`);
}

const okCreds = matchesCORSCredentialsList(
  req.headers.get('Origin') ?? undefined,
  allowedCreds,
);
```

Credentials (subdomains required):

```typescript
const allowedCredsWildcard = ['https://*.example.com']; // consider risk

for (const e of allowedCredsWildcard) {
  const v = validateConfigEntry(e, 'origin');
  if (!v.valid) throw new Error(`Invalid: ${e} (${v.info})`);
}

const okCredsWildcard = matchesCORSCredentialsList(
  req.headers.get('Origin') ?? undefined,
  allowedCredsWildcard,
  { allowWildcardSubdomains: true },
);
```
