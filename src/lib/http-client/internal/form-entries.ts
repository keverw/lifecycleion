import { isPlainRecord } from './plain-record';
import { isBunRuntime } from '../../internal/is-bun-runtime';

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
 * The name a file part named `name` is sent under, on every runtime: its last segment, as
 * the form-data package sends it (`path.basename`, a Windows drive prefix included). A
 * file backed by a path on Bun - `Bun.file()`, `openAsBlob` - reports the path as its name,
 * even when appended under another, and a form's entries do not tell it from a `File`
 * named with a slash, so a local path is never sent: it is no business of the server's.
 * Trailing separators are dropped first, so `/home/me/dir/` is sent as `dir`. A name with
 * no segment left (`/`, `C:\\`) is sent as it is. `\\` and a drive prefix count on
 * Windows only, as there, and in a browser, which has no `process` to say which system it
 * runs on: a name a browser hands over carries no path, so one with a `\\` in it was put
 * there. Handed the name rather than the part, so each use reads a part's name once.
 */
export function filePartNameToSend(name: unknown): unknown {
  if (typeof name !== 'string') {
    return name;
  }

  const isWindows =
    typeof process === 'undefined' || process.platform === 'win32';
  const isSeparator = (char: string): boolean =>
    char === '/' || (isWindows && char === '\\');

  // A drive prefix (`C:`) is a local path too, as `path.win32.basename` reads it.
  const root = isWindows && /^[A-Za-z]:/.test(name) ? 2 : 0;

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
  return start === end ? name : name.slice(start, end);
}

/**
 * The name a file part is sent under (see `filePartNameToSend`) where that is not the name
 * it reports, and `undefined` where it is. On Bun, a part reported with no name - a
 * `Blob`, or a `File` named `''` - is sent as `blob`, as `FormData` names a nameless
 * `Blob`. Reads the part's `name` once.
 */
export function renamedFilePartName(file: unknown): string | undefined {
  const name: unknown = (file as File).name;
  const nameToSend = filePartNameToSend(name);
  const filename =
    typeof nameToSend === 'string'
      ? nameToSend
      : isBunRuntime
        ? 'blob'
        : undefined;

  return filename === name ? undefined : filename;
}

/**
 * A form's entries with each file under the name it is sent by (see `fileNamed`). Not on
 * Bun, where a `File` made from a form's file renames that file, and the caller's,
 * too: there the entries are as they were, and each place that sends one names it (see
 * `formAsSent`, NodeAdapter's encoder, MockAdapter). Every other entry is as it was.
 */
export function entriesAsSent(
  entries: ReadonlyArray<[string, FormDataEntryValue]>,
): Array<[string, FormDataEntryValue]> {
  if (isBunRuntime) {
    return [...entries];
  }

  return entries.map(([key, value]): [string, FormDataEntryValue] => {
    if (typeof value === 'string') {
      return [key, value];
    }

    const filename = renamedFilePartName(value);
    return filename === undefined
      ? [key, value]
      : [key, fileNamed(value, filename)];
  });
}

/**
 * `form` as a transport is handed it, each file under the name it is sent by: the form
 * itself where none is renamed, and otherwise a new one. On Bun a file is appended under
 * its new name (see `entriesAsSent`), which Bun's encoding sends it by. Read through the
 * intrinsic `entries`, once (see `formEntries`). Throws where a file's `name`, `type` or
 * `lastModified` getter throws.
 */
export function formAsSent(form: FormData): FormData {
  const entries = [...formEntries(form)];
  const names = entries.map(([, value]) =>
    typeof value === 'string' ? undefined : renamedFilePartName(value),
  );

  if (names.every((name) => name === undefined)) {
    return form;
  }

  const sent = new FormData();
  for (const [index, [key, value]] of entries.entries()) {
    const filename = names[index];
    if (filename === undefined || typeof value === 'string') {
      sent.append(key, value);
    } else if (isBunRuntime) {
      sent.append(key, value, filename);
    } else {
      sent.append(key, fileNamed(value, filename));
    }
  }

  return sent;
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
