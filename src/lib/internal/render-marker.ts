import { REDACTION_FAILED_MARKER } from './default-redact-function';

/**
 * What stands in a masked copy for a value the renderer must not print.
 *
 * An object rather than the text it prints as: a caller's data can hold that text, and what
 * the renderer decides from a marker must not be decided by data. An object with an
 * `additionalInfo` is printed as an error, for one, and stays one when that was withheld. A
 * class of its own, so that every walk takes one for a single value and not a container.
 */
class RenderMarker {
  // Hard private, so that a marker holds nothing a walk could take for a caller's data.
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
  }

  public toString(): string {
    return this.#text;
  }
}

/** For an object the renderer is already printing. */
export const CIRCULAR: object = Object.freeze(new RenderMarker('<circular>'));

/** For a value that redaction could not mask. */
export const WITHHELD: object = Object.freeze(
  new RenderMarker(REDACTION_FAILED_MARKER),
);
