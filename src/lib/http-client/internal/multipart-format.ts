/**
 * The multipart/form-data encoding's text - field names, filenames, string values, part
 * headers - and a form's encoded size, as the WHATWG algorithm `fetch` uses writes them
 * (see `multipart.ts`, which writes the body). Kept free of Node modules, so MockAdapter
 * reads a form as a server would receive it on any platform.
 */

import { filePartNameToSend } from './form-entries';
import { isByteCount } from './progress';
import { utf8ByteLength } from './utf8-length';
import { trimSpacesAndTabs } from '../../internal/ascii-text';

/**
 * Escape a field name or filename for its quoted Content-Disposition parameter, as the
 * WHATWG multipart/form-data encoding does and as `fetch` sends a `FormData` (undici,
 * Bun, browsers): `"`, CR and LF are percent-encoded, nothing is backslash-escaped, and
 * the name is otherwise sent as UTF-8.
 *
 * Matched exactly rather than improved on, because the servers on the other end parse
 * what browsers send. RFC 7578 4.2 forbids `filename*=` in multipart/form-data and the
 * WHATWG parsers (Bun, undici/Node, Deno, Workers) ignore it, so with the RFC 5987 form
 * and a lossy ASCII fallback they would read `résumé.pdf` as `resume.pdf` and `日本語.pdf`
 * as `.pdf`; and a backslash-escaped `a\"b` would reach them as `a\\"b`.
 * With CR and LF encoded a name still cannot start a header of its own.
 */
function escapeDispositionValue(value: string): string {
  return value.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22');
}

/** Line breaks as CRLF, as the WHATWG encoding writes field names and string values. */
export function normalizeLinefeeds(value: string): string {
  return value.replace(/\r?\n|\r/g, '\r\n');
}

/** A field name as the WHATWG encoding writes it: line breaks normalized, then escaped. */
export function formatFieldName(name: string): string {
  return escapeDispositionValue(normalizeLinefeeds(name));
}

/** `value` without one leading U+FEFF, which Node's parser drops as a byte order mark. */
export function withoutLeadingBOM(value: string): string {
  return value.startsWith('\uFEFF') ? value.slice(1) : value;
}

/**
 * A field name or filename as Node's multipart parser (undici's, behind `Request` and
 * `Response`'s `formData()`) reads it off the wire: one leading U+FEFF dropped, as its
 * UTF-8 decoding drops a byte order mark, and `%0A`, `%0D` (either case) and `%22`
 * decoded back to LF, CR and `"`, a literal sequence the encoding left alone included.
 */
function parseDispositionValue(value: string): string {
  return withoutLeadingBOM(value)
    .replace(/%0A/gi, '\n')
    .replace(/%0D/gi, '\r')
    .replace(/%22/g, '"');
}

/**
 * A string value as Node's multipart parser reads it: line breaks as CRLF, as the encoding
 * writes them, and up to two leading U+FEFF dropped - the value is decoded twice, each
 * decoding dropping one as a byte order mark.
 */
export function parsedFieldValue(value: string): string {
  return withoutLeadingBOM(withoutLeadingBOM(normalizeLinefeeds(value)));
}

/** A field name as Node's multipart parser reads it from `formatFieldName`'s spelling. */
export function parsedFieldName(name: string): string {
  return parseDispositionValue(formatFieldName(name));
}

/** A filename as Node's multipart parser reads it from the spelling the encoding writes. */
export function parsedFilename(filename: string): string {
  return parseDispositionValue(escapeDispositionValue(filename));
}

/** A filename as the WHATWG encoding writes it: escaped, never renamed. */
function formatFilename(filename: string): string {
  return `filename="${escapeDispositionValue(filename)}"`;
}

/**
 * Sanitizes a MIME type string for safe use in a multipart Content-Type header.
 *
 * Browser and Node.js `File.type` values are normally clean, but a
 * programmatically constructed File could carry CR/LF sequences that would
 * inject extra headers into the multipart part. Those are stripped, and so are
 * the other control characters, which a strict parser refuses the whole form for.
 */
export function sanitizeContentType(raw: string): string {
  // Tab is kept: a header value may hold one.
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, '');
}

/** A string part, whole - its Content-Disposition, value and trailing CRLF - as it is sent. */
function formatStringPart(fieldName: string, value: string): string {
  return `Content-Disposition: form-data; name="${fieldName}"\r\n\r\n${normalizeLinefeeds(value)}\r\n`;
}

/**
 * A file part's headers - its Content-Disposition with the filename, and its Content-Type -
 * as they are sent. Reads the caller's `name` and `type`, so it can throw: a
 * getter that throws, or a `type` that is not a string, is refused with a `TypeError` the
 * callers turn into {@link sourceReadFailure}.
 */
function formatFilePartHeaders(
  fieldName: string,
  value: unknown,
): { head: string; sent: Omit<SentFilePart, 'size'> } {
  // A `File` named `''` is sent as `filename=""`, as browsers send it (a server reads it as
  // no file chosen); only a part with no name at all is `blob`.
  const partName = filePartNameToSend((value as File).name);
  const filename = typeof partName === 'string' ? partName : 'blob';
  const type: unknown = (value as Blob).type;

  if (typeof type !== 'string') {
    throw new TypeError('Request body part has a type that is not a string');
  }

  const contentType = sanitizeContentType(type) || 'application/octet-stream';

  return {
    head: `Content-Disposition: form-data; name="${fieldName}"; ${formatFilename(filename)}\r\nContent-Type: ${contentType}\r\n\r\n`,
    // As a server's parser reads the header back: without its surrounding whitespace.
    sent: { filename, type: trimSpacesAndTabs(contentType) },
  };
}

/** A file part's filename and `type` as they were read to be sent. */
export interface SentFilePart {
  /** The filename sent, before the encoding: the last segment of its name, or `blob`. */
  filename: string;
  /** The part's `Content-Type`, as a server's parser gives it to the file it reads. */
  type: string;
  /** The bytes the part was measured at: its `Content-Length` share. */
  size: number;
}

/** A form's multipart body as `measureMultipartEntries` sizes it. */
export interface MeasuredMultipart {
  /** The whole body's bytes, closing delimiter included. */
  totalSize: number;
  /** Each file part's payload bytes, in order. */
  partSizes: number[];
  /** Each part's head, in order: a string field's whole part, or a file part's headers. */
  partHeads: string[];
  /** Each file part's filename and `type` as read for its head, in order. */
  sentFileParts: SentFilePart[];
}

/**
 * Returns the exact byte length of the multipart body for a form's entries, already read,
 * and a boundary — without writing anything — with each file part's size and each part's
 * head as formatted: a string field's whole part, or a file part's headers.
 *
 * `serializeMultipartFormData` (in `multipart.ts`) writes the heads and sizes returned
 * here, so a caller's `name` or `type` getter is read once, and the headers sent are the
 * ones counted.
 *
 * Why this exists: Node can stream the body without precomputing it, but then
 * upload progress would be indeterminate. By counting the exact bytes first,
 * NodeAdapter sets Content-Length up front and reports real 0–100% progress during
 * serialization instead of guesswork. MockAdapter reports the same Content-Length to a
 * route, under its own boundary.
 */
export function measureMultipartEntries(
  entries: Iterable<[string, FormDataEntryValue]>,
  boundary: string,
): MeasuredMultipart {
  let size = 0;
  const partSizes: number[] = [];
  const partHeads: string[] = [];
  const sentFileParts: SentFilePart[] = [];

  for (const [name, value] of entries) {
    const fieldName = formatFieldName(name);

    // Every part starts with its own opening boundary line.
    size += utf8ByteLength(`--${boundary}\r\n`);

    if (typeof value === 'string') {
      // String part wire format:
      //   Content-Disposition header
      //   blank line
      //   raw string value
      //   trailing CRLF before the next boundary
      const partHead = formatStringPart(fieldName, value);
      partHeads.push(partHead);
      size += utf8ByteLength(partHead);
    } else {
      // File/blob part wire format:
      //   Content-Disposition header (with filename)
      //   Content-Type header
      //   blank line
      //   raw file bytes
      //   trailing CRLF before the next boundary
      const { head: partHead, sent } = formatFilePartHeaders(fieldName, value);
      partHeads.push(partHead);
      size += utf8ByteLength(partHead);
      // Blob.size is already the exact byte length of the binary payload - for a real
      // `Blob`. A subclass's getter can answer anything, and a non-integer here would go
      // out as the `Content-Length`.
      const partSize: unknown = (value as Blob).size;

      if (!isByteCount(partSize)) {
        throw new TypeError(
          'Request body part has a size that is not a byte count',
        );
      }

      partSizes.push(partSize);
      sentFileParts.push({ ...sent, size: partSize });
      size += partSize;
      size += utf8ByteLength('\r\n');
    }
  }

  // Final terminating boundary line — note the extra trailing `--`.
  size += utf8ByteLength(`--${boundary}--\r\n`);
  // Each part a byte count, but the sum past one: a rounded total would go out as the
  // `Content-Length`.
  if (!Number.isSafeInteger(size)) {
    throw new RangeError('Request body is too large to measure exactly');
  }

  return { totalSize: size, partSizes, partHeads, sentFileParts };
}
