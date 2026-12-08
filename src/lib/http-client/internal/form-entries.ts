import { isPlainRecord } from './plain-record';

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
 * The name a file part reported as `name` is sent under (see `filePartNameToSend`): a part
 * reported with no name - on Bun, a `Blob`, or a `File` named `''` - as `blob`, as
 * `FormData` names a nameless `Blob`.
 */
function sentFilePartName(name: unknown): string {
  const nameToSend = filePartNameToSend(name);
  return typeof nameToSend === 'string' ? nameToSend : 'blob';
}

/**
 * How this runtime's forms let a file be renamed, and report a filename, as
 * `detectFormNaming` found them.
 */
export interface FormNaming {
  /**
   * `'copy'`: a new `File` over the bytes a form's file holds (see `fileNamed`) leaves the
   * caller's file and form as they were - the standard. `'in-place'`: it renames them too,
   * but a form's `entries()` hand out a new `File` each read, renamed through `File`'s own
   * `name` setter without reaching them (see `renameEntryFile`). `'none'`: neither, so a
   * file is renamed by appending it to a form of its own under the name it is sent by,
   * where that form reports it (`isAppendedFilenameReported`), and is otherwise left as it
   * was: a form handed on still appends it under that name.
   */
  renaming: 'copy' | 'in-place' | 'none';
  /**
   * Whether a file appended under a filename (`append(key, file, name)`) is reported by
   * that name, as the standard has it, rather than kept beside it for the encoding alone:
   * by a new `File`, the one appended keeping its own name.
   */
  isAppendedFilenameReported: boolean;
}

/**
 * How this runtime's forms let a file be renamed (see {@link FormNaming}), found by trying
 * it on a form and files of its own, rather than told by a runtime or its version: Bun's
 * forms and files differ from the standard in ways that change as Bun fixes them, each
 * tracked upstream (as of Bun 1.4.0):
 * - A file appended under a filename keeps reporting its old name, a part with no name has
 *   its name written when it is first read, and a `File` named `''` reports none:
 *   https://github.com/oven-sh/bun/pull/48061 (https://github.com/oven-sh/bun/issues/39845)
 * - A `Blob` appended with no filename is sent as `filename=""` and reports no name,
 *   rather than `blob`: https://github.com/oven-sh/bun/pull/45373
 *   (https://github.com/oven-sh/bun/issues/14725)
 * - A copy of a `File` (`slice()`, `new Blob([file])`) keeps sharing its name, so
 *   `new File([formFile], name)` renames the caller's file too:
 *   https://github.com/oven-sh/bun/pull/45401 (https://github.com/oven-sh/bun/issues/43691)
 * - A form's `entries()` hand out the caller's own `File` rather than a new one, which
 *   rules out renaming in place: https://github.com/oven-sh/bun/pull/44833 (merged after
 *   1.4).
 * Anything that throws while trying is answered as `'none'`.
 */
export function detectFormNaming(): FormNaming {
  try {
    const appendedFile = new File(['x'], 'a.txt');
    const appended = new FormData();
    appended.append('probe', appendedFile, 'b.txt');
    const appendedEntry = firstEntryValue(appended);
    const isAppendedFilenameReported =
      appendedEntry !== appendedFile &&
      (appendedEntry as File).name === 'b.txt' &&
      appendedFile.name === 'a.txt';

    // Each way tried on a form and file of its own, as one that fails may rename them.
    const probeForm = (): {
      entry: () => unknown;
      isUntouched: () => boolean;
      original: File;
    } => {
      const original = new File(['x'], 'dir/a.txt');
      const form = new FormData();
      form.append('probe', original);
      return {
        entry: () => firstEntryValue(form),
        isUntouched: () =>
          original.name === 'dir/a.txt' &&
          (form.get('probe') as File).name === 'dir/a.txt',
        original,
      };
    };

    const copied = probeForm();
    const copy = fileNamed(copied.entry() as File, 'a.txt');
    if (copy.name === 'a.txt' && copied.isUntouched()) {
      return { renaming: 'copy', isAppendedFilenameReported };
    }

    const renamed = probeForm();
    const fresh = renamed.entry();
    if (
      fresh !== renamed.original &&
      typeof Object.getOwnPropertyDescriptor(File.prototype, 'name')?.set ===
        'function'
    ) {
      renameEntryFile(fresh as File, 'a.txt');
      if ((fresh as File).name === 'a.txt' && renamed.isUntouched()) {
        return { renaming: 'in-place', isAppendedFilenameReported };
      }
    }

    return { renaming: 'none', isAppendedFilenameReported };
  } catch {
    return { renaming: 'none', isAppendedFilenameReported: false };
  }
}

/** The value of `form`'s first entry, read through `formEntries`. */
function firstEntryValue(form: FormData): unknown {
  const entries: Array<[string, FormDataEntryValue]> = [...formEntries(form)];
  return entries[0][1];
}

/** This runtime's {@link FormNaming}, found once, as the module loads. */
const runtimeFormNaming = detectFormNaming();

/** This runtime's {@link FormNaming} (see `detectFormNaming`). */
export function formNaming(): FormNaming {
  return runtimeFormNaming;
}

/**
 * A form's entries with each file under the name it is sent by, as `naming` lets it be
 * renamed: a new `File` of the bytes it holds (see `fileNamed`), the entry itself renamed
 * in place (see `renameEntryFile`), or, where neither leaves the caller's file alone, as a
 * form of its own reports it once appended under that name (see `appendedUnder`), or as
 * it was. `entries` must be read from the form for this call, as `[...formEntries(form)]`,
 * and are not appended to another form (see `formAsSent`). Every other entry is as it
 * was. Reads each file's `name` once.
 */
export function entriesAsSent(
  entries: ReadonlyArray<[string, FormDataEntryValue]>,
  naming: FormNaming = formNaming(),
): Array<[string, FormDataEntryValue]> {
  return entries.map(([key, value]): [string, FormDataEntryValue] => {
    if (typeof value === 'string') {
      return [key, value];
    }

    const name: unknown = value.name;
    const filename = sentFilePartName(name);
    return [key, renamedFile(value, name, filename, naming, false)];
  });
}

/**
 * `entries` as {@link entriesAsSent} made them and a multipart measurement read them, each
 * file under what `readFilename` reads the filename it was sent by as - a server's parser
 * - as `naming` lets it be renamed, even where that is the name it has: a server receives
 * a file of its own. Made from `sentFiles`, what the measurement read of each file part in
 * order, and the file's own bytes and modification time, so none of the caller's getters
 * runs again and a name the caller's file changes to later is not read. A file here may
 * be a plain `File` over a subclass's bytes. Where `naming` makes a copy, the copy takes
 * the part's `Content-Type` as its `type`. Where it renames the form's own file in place
 * or hands back the caller's, the file keeps its own `type`: Bun's own readers of a file
 * (`new Response(file)`, `structuredClone`, another form) read its type from its bytes,
 * where a property set over it would not reach them.
 */
export function entriesAsRead(
  entries: ReadonlyArray<[string, FormDataEntryValue]>,
  readFilename: (sent: string) => string,
  sentFiles: ReadonlyArray<{ filename: string; type: string; size: number }>,
  naming: FormNaming = formNaming(),
): Array<[string, FormDataEntryValue]> {
  let fileIndex = 0;
  return entries.map(([key, value]): [string, FormDataEntryValue] => {
    if (typeof value === 'string') {
      return [key, value];
    }

    const sent = sentFiles[fileIndex];
    fileIndex++;
    const filename = readFilename(sent.filename);
    switch (naming.renaming) {
      case 'copy':
        return [key, receivedFile(value, filename, sent)];
      case 'in-place':
        renameEntryFile(value, filename);
        return [key, value];
      case 'none':
        return [
          key,
          naming.isAppendedFilenameReported
            ? appendedUnder(value, filename)
            : value,
        ];
    }
  });
}

/**
 * A new form of `form`'s entries, each file under the name it is sent by (see
 * `entriesAsSent`), for a transport or an observer to be handed: always a new one, so an
 * entry the caller adds later - from an upload callback, say - is not sent unnamed. A file
 * that does not hold the name it is sent by, and every file where a form does not report
 * the filename a file was appended under (Bun), is appended under that name too, which
 * the encoding sends whatever name its entry reports: so a filename a file was appended
 * under that its entry does not report is not sent either, a part with no name is sent
 * as `blob`, and a file that could not be renamed is still sent by that name. Read through the intrinsic `entries`,
 * once (see `formEntries`). Throws where a file's `name`, `type` or `lastModified` getter
 * throws.
 */
export function formAsSent(
  form: FormData,
  naming: FormNaming = formNaming(),
): FormData {
  const sent = new FormData();

  const entries: Array<[string, FormDataEntryValue]> = [...formEntries(form)];
  for (const [key, value] of entries) {
    if (typeof value === 'string') {
      sent.append(key, value);
      continue;
    }

    const name: unknown = value.name;
    const filename = sentFilePartName(name);
    const file = renamedFile(value, name, filename, naming, true);
    // Appended under the name it is sent by, so the encoding sends that name, unless the
    // form reports a filename and the file already holds it: appended under one, Node
    // makes a new `File` of a caller's `File` subclass that its own `size` does not fit.
    const isNamedAsSent =
      file === value ? name === filename : file.name === filename;
    if (naming.isAppendedFilenameReported && isNamedAsSent) {
      sent.append(key, file);
    } else {
      sent.append(key, file, filename);
    }
  }

  return sent;
}

/**
 * `file`, reported as `name`, under `filename` as `naming` lets it be renamed (see
 * `entriesAsSent`). Renamed in place not where it has no name and is appended to another
 * form under a filename (`isReappended`): once that is read, Bun may report the name to
 * the caller's own `Blob` or `File`.
 */
function renamedFile(
  file: File,
  name: unknown,
  filename: string,
  naming: FormNaming,
  isReappended: boolean,
): File {
  if (filename === name) {
    return file;
  }

  switch (naming.renaming) {
    case 'copy':
      return fileNamed(file, filename);
    case 'in-place':
      if (!isReappended || (typeof name === 'string' && name !== '')) {
        renameEntryFile(file, filename);
      }
      return file;
    case 'none':
      return naming.isAppendedFilenameReported
        ? appendedUnder(file, filename)
        : file;
  }
}

/**
 * `file` as a form of its own reports it once appended under `filename` - a new `File`
 * of that name, where the form reports the filename a file is appended under (see
 * `FormNaming`) - or `file` itself where that form does not.
 */
function appendedUnder(file: File, filename: string): File {
  const form = new FormData();
  form.append('file', file, filename);
  const entry = firstEntryValue(form);
  return entry instanceof File && entry.name === filename ? entry : file;
}

/**
 * Renames a `File` a form's `entries()` handed out, through the `name` setter Bun's
 * `File` has: where each read of a form's entries hands out a new `File` over the same
 * bytes (see `detectFormNaming`), renaming one renames neither the form's nor the
 * caller's, and copies nothing. Even unrenamed, a part with no name, once read in the
 * form it was appended to under a filename, may report that name to the caller's: Bun
 * shares a part with no name's name with them, which no form built without copying its
 * bytes avoids. A `File` made from one instead (`new File([file], name)`) would rename
 * the caller's too, and one made with another part beside it would lose the bytes of a
 * file backed by a path.
 */
function renameEntryFile(file: File, filename: string): void {
  (file as { name: string }).name = filename;
}

/**
 * A new `File` of the bytes `file` holds, named `filename`, of `type`, as a server receives
 * it: read through the intrinsic `slice`, so no getter of a subclass's runs, and stamped
 * with the time it is made, as a parser stamps a file it reads - a multipart part carries
 * no modification time. Refused, as NodeAdapter's writer refuses it, where those bytes
 * are what is sent - the file streams through the built-in `stream()` - and are not the
 * `size` the part was measured at. A file with a `stream()` of its own sends what that
 * produces: its bytes here are the ones it holds, for a caller to replace with what its
 * `stream()` produces (see MockAdapter's `withStreamedFiles`).
 */
function receivedFile(
  file: File,
  filename: string,
  sent: { type: string; size: number },
): File {
  const received = new File([Blob.prototype.slice.call(file)], filename, {
    type: sent.type,
  });
  if (received.size !== sent.size && streamsHeldBytes(file)) {
    throw new Error(
      `Request body source did not match its Content-Length: part expected ${String(sent.size)} bytes, received ${String(received.size)}`,
    );
  }
  return received;
}

/**
 * Whether `file` streams through the built-in `Blob.prototype.stream`, so the bytes it
 * holds are the ones sent. A `stream` that cannot be read is taken as its own.
 */
export function streamsHeldBytes(file: File): boolean {
  try {
    return Reflect.get(file, 'stream') === Blob.prototype.stream;
  } catch {
    return false;
  }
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
