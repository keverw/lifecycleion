import { isPlainRecord } from './plain-record';
import { isBunRuntime } from '../../internal/is-bun-runtime';

/**
 * Whether forms are Bun's, whose entries are renamed in place (see `renameEntryFile`):
 * Bun, told by its global, whose `File` has a `name` setter - so a stand-in global of the
 * name elsewhere, with a standard `File`, is not taken for it.
 *
 * Bun's `FormData` and `File` names differ from the standard in ways this module works
 * around, each tracked upstream (open as of Bun 1.4):
 * - A file appended under a filename keeps reporting its old name, a part with no name has
 *   its name written when it is first read, and a `File` named `''` reports none:
 *   https://github.com/oven-sh/bun/pull/48061 (https://github.com/oven-sh/bun/issues/39845)
 * - A `Blob` appended with no filename is sent as `filename=""` and reports no name,
 *   rather than `blob`: https://github.com/oven-sh/bun/pull/45373
 *   (https://github.com/oven-sh/bun/issues/14725)
 * - A copy of a `File` (`slice()`, `new Blob([file])`) keeps sharing its name:
 *   https://github.com/oven-sh/bun/pull/45401 (https://github.com/oven-sh/bun/issues/43691)
 * Once those land, the Bun branches here - renaming in place, `blob` for a part with no
 * name - may be simplified.
 */
const isBunFormData = ((): boolean => {
  if (!isBunRuntime || typeof File !== 'function') {
    return false;
  }

  try {
    return (
      typeof Object.getOwnPropertyDescriptor(File.prototype, 'name')?.set ===
      'function'
    );
  } catch {
    return false;
  }
})();

/**
 * `form`'s entries, read through the intrinsic `FormData.prototype.entries`, as the client
 * reads a form everywhere: a subclass's or a `Proxy`'s own `entries` would report entries
 * the form does not hold, and a `Proxy` over a form, which has no internal slots, throws
 * here. Read live, so an entry appended while they are read is reached.
 */
export function formEntries(form: FormData): ReturnType<FormData['entries']> {
  return FormData.prototype.entries.call(form);
}

/**
 * Whether `value` is a form, told by `FormData`'s own `has` - the intrinsic one, which the
 * runtime answers only for a real form, a subclass's included - as the client tells one
 * everywhere, rather than by `instanceof` alone: an object that only inherits from
 * `FormData.prototype`, or a `Proxy` over a form, has no entries to read and is no form.
 * Where `has` checks the internal slot (Bun, browsers), a form from another realm (an
 * iframe) is one; Node's checks `instanceof` as well. An array, bytes, or a plain record
 * (see `isPlainRecord`, any realm's) - a JSON body - is answered without asking, as `has` throws
 * for anything that is not a form; a form reparented onto one of those is no form here.
 */
export function isFormData(value: unknown): value is FormData {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  try {
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      return false;
    }

    if (isPlainRecord(value)) {
      return false;
    }

    FormData.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `value` is a form of a runtime whose `FormData` has no `has` - React Native's,
 * which holds only `append`, `getAll` and `getParts` - so {@link isFormData} cannot tell
 * one by its methods: told by `instanceof` there instead. Never on a runtime whose
 * `FormData` has `has`, where a form is told by {@link isFormData} alone.
 * For FetchAdapter and XHRAdapter, which hand such a form to their runtime's transport to
 * send, and for the Content-Type they drop beside it; nothing here reads one's entries.
 * With no brand to ask, a `Proxy` over such a form, or an object that only inherits from
 * its prototype, is taken as one there too: the transport is then what refuses it.
 */
export function isMethodlessFormData(value: unknown): boolean {
  try {
    return (
      typeof FormData === 'function' &&
      typeof (FormData.prototype as Partial<FormData>).has !== 'function' &&
      value instanceof FormData
    );
  } catch {
    return false;
  }
}

/**
 * The name a file part named `name` is sent under, on every runtime and system: its last
 * segment, as the form-data package sends it (`path.basename`). A file backed by a path on
 * Bun - `Bun.file()`, `openAsBlob` - reports the path as its name, even when appended
 * under another, and a form's entries do not tell it from a `File` named with a slash, so
 * a local path is never sent: it is no business of the server's. `/` and `\\` both
 * separate segments, and a drive prefix (`C:`) begins one, as `path.win32.basename` reads
 * them, whatever system this runs on: a name a browser hands over carries no path, and one
 * with a `\\` in it was put there, so no system is told apart. Trailing separators are
 * dropped first, so `/home/me/dir/` is sent as `dir`. A name with no segment left (`/`,
 * `C:\\`) is sent as it is. The drive prefixes the last segment starts with are dropped
 * too, in one pass, so the name sent is sent as itself (`reports/C:q1.csv` as `q1.csv`,
 * not `C:q1.csv`), and each place that applies the rule to a name another already applied
 * it to sends the same one. Handed the
 * name rather than the part, so each use reads a part's name once.
 */
export function filePartNameToSend(name: unknown): unknown {
  if (typeof name !== 'string') {
    return name;
  }

  const isSeparator = (char: string): boolean => char === '/' || char === '\\';
  const isDriveAt = (index: number): boolean =>
    /[A-Za-z]/.test(name[index]) && name[index + 1] === ':';

  // A drive prefix (`C:`) is a local path too, as `path.win32.basename` reads it.
  const root = isDriveAt(0) ? 2 : 0;

  let end = name.length;
  while (end > root && isSeparator(name[end - 1])) {
    end--;
  }

  let start = end;
  while (start > root && !isSeparator(name[start - 1])) {
    start--;
  }

  // A name of separators alone names no path, and is left as it is: sent as `filename=""`,
  // a server would read the part as no file chosen.
  if (start === end) {
    return name;
  }

  // The segment holds no separator, so only the drive prefixes it starts with are left to
  // strip, each in turn, as taking the segment again would strip them: one that is the
  // whole of what is left (`C:`) is kept.
  while (end - start > 2 && isDriveAt(start)) {
    start += 2;
  }

  return name.slice(start, end);
}

/**
 * The name a file part reported as `name` is sent under (see `filePartNameToSend`), or
 * `undefined` for a part reported with no name off Bun, which each transport names itself.
 * On Bun, such a part - a `Blob`, or a `File` named `''` - is sent as `blob`, as
 * `FormData` names a nameless `Blob`.
 */
function sentFilePartName(name: unknown): string | undefined {
  const nameToSend = filePartNameToSend(name);
  if (typeof nameToSend === 'string') {
    return nameToSend;
  }

  return isBunFormData ? 'blob' : undefined;
}

/**
 * A form's entries with each file under the name it is sent by: off Bun a new `File` of
 * the bytes it holds (see `fileNamed`), and on Bun the entry itself, renamed (see
 * `renameEntryFile`). `entries` must be read from the form for this call, as
 * `[...formEntries(form)]`, and are not appended to another form (see `formAsSent`).
 * Every other entry is as it was. Reads each file's `name` once.
 */
export function entriesAsSent(
  entries: ReadonlyArray<[string, FormDataEntryValue]>,
): Array<[string, FormDataEntryValue]> {
  return entries.map(([key, value]): [string, FormDataEntryValue] => {
    if (typeof value === 'string') {
      return [key, value];
    }

    const name: unknown = value.name;
    const filename = sentFilePartName(name);
    if (filename === undefined || filename === name) {
      return [key, value];
    }

    if (isBunFormData) {
      renameEntryFile(value, filename);
      return [key, value];
    }

    return [key, fileNamed(value, filename)];
  });
}

/**
 * A new form of `form`'s entries, each file under the name it is sent by (see
 * `entriesAsSent`), for a transport or an observer to be handed: always a new one, so an
 * entry the caller adds later - from an upload callback, say - is not sent unnamed. On
 * Bun each file is appended under that name too, which Bun's encoding sends rather than
 * the name its entry reports, so a filename a file was appended under, which its entry
 * does not report, is not sent either, and a part with no name is sent as `blob`. Read
 * through the intrinsic `entries`, once (see `formEntries`). Throws where a file's
 * `name`, `type` or `lastModified` getter throws.
 */
export function formAsSent(form: FormData): FormData {
  const entries: Array<[string, FormDataEntryValue]> = [...formEntries(form)];

  if (!isBunFormData) {
    const sent = new FormData();
    for (const [key, value] of entriesAsSent(entries)) {
      sent.append(key, value);
    }

    return sent;
  }

  const sent = new FormData();
  for (const [key, value] of entries) {
    if (typeof value === 'string') {
      sent.append(key, value);
      continue;
    }

    const name: unknown = value.name;
    // Always a string on Bun (see `sentFilePartName`).
    const filename = sentFilePartName(name) as string;
    // A part with no name is appended under `blob` without being renamed (see
    // `renameEntryFile`).
    if (filename !== name && typeof name === 'string' && name !== '') {
      renameEntryFile(value, filename);
    }
    sent.append(key, value, filename);
  }

  return sent;
}

/**
 * Renames a `File` a Bun form's `entries()` handed out, through the `name` setter Bun's
 * `File` has: each read of a form's entries hands out a new `File` over the same bytes,
 * so renaming one renames neither the form's nor the caller's, and copies nothing. Not
 * one with no name that is then appended under a filename, which Bun may then report to
 * the caller's own `Blob` or `File` too. Even unrenamed, such a part's name, once read in
 * the form it was appended to, may reach the caller's: Bun shares a part with no name's
 * name with them, which no form built without copying its bytes avoids. A `File` made
 * from it instead (`new File([file], name)`)
 * would rename the caller's too, and one made with another part beside it would lose the
 * bytes of a file backed by a path.
 */
function renameEntryFile(file: File, filename: string): void {
  (file as { name: string }).name = filename;
}

/**
 * A new `File` of the bytes `file` holds, named `filename`, with its type and
 * `lastModified`: read through `Blob.prototype.slice`, so a subclass's own `size` or
 * `stream()` does not stand in for them, as Node's `FormData.append` would let its `size`.
 */
function fileNamed(file: File, filename: string): File {
  return new File([Blob.prototype.slice.call(file)], filename, {
    type: file.type,
    lastModified: file.lastModified,
  });
}
