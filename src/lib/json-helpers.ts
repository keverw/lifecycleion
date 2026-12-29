import { EOL } from './constants';

/**
 * Formats a JSON value as a string.
 *
 * @param value - The value to format as JSON.
 * @param isHuman - Optional boolean to format JSON for human readability. Defaults to false.
 * @returns The formatted JSON string.
 * @throws {TypeError} For a value JSON cannot represent, such as `undefined`, a function or
 *   a symbol, as `JSON.stringify()` throws for a cycle or a `bigint`.
 */

export function formatJSON(value: unknown, isHuman: boolean = false): string {
  // Typed as a string, but `undefined` for a value that has no JSON.
  const json = JSON.stringify(value, null, isHuman ? 2 : 0) as
    string | undefined;

  if (json === undefined) {
    throw new TypeError(
      `formatJSON cannot represent this value as JSON (${typeof value})`,
    );
  }

  return json + (isHuman ? EOL : '');
}
