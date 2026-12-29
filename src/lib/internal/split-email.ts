/**
 * What ends a hostname: anything but a letter, a digit, `.`, `-` or `_`. An internationalized
 * name can hold a few more, such as the Catalan `·`, and ends early. That hides more of it,
 * where taking one of those for part of the name could leave the text after it readable.
 */
const HOST_END = /[^\p{L}\p{M}\p{N}._-]/u;

/** What an address does not hold before its `@`, so that the text up to it is something else. */
const USER_START = /[\s<>()[\]",;:]/;

/** The parts of a value holding an `@`. Joined, with the `@` after `user`, they are the value. */
export interface EmailParts {
  /** Text before the address, such as a display name. */
  before: string;
  user: string;
  host: string;
  /** Text after the address. */
  after: string;
}

/** Whether an odd number of backslashes comes before the character at `at`. */
function isEscaped(text: string, at: number): boolean {
  let start = at;

  while (text.charAt(start - 1) === '\\') {
    start--;
  }

  return (at - start) % 2 === 1;
}

/** Where the address that ends in `front` starts. */
function userStart(front: string): number {
  if (front.includes('@')) {
    return 0;
  }

  // A quoted local part, such as `"john doe"`.
  if (front.endsWith('"')) {
    for (let at = front.length - 2; at >= 0; at--) {
      if (front.charAt(at) === '"' && !isEscaped(front, at)) {
        return at;
      }
    }

    return 0;
  }

  let start = front.length;

  while (start > 0 && !USER_START.test(front.charAt(start - 1))) {
    start--;
  }

  return start;
}

/**
 * Split a value holding an `@` at the last one.
 *
 * With more than one, `user` is everything before the last, since it can hold another address.
 * The hostname is a bracketed address literal, or everything up to {@link HOST_END}. Found by
 * where it ends, since matching all of it runs a regex engine out of stack on a very long one.
 */
export function splitEmail(value: string): EmailParts {
  const at = value.lastIndexOf('@');
  const front = value.slice(0, at);
  const domain = value.slice(at + 1);
  const literalEnd = domain.startsWith('[') ? domain.indexOf(']') + 1 : 0;
  const start = userStart(front);
  let end = literalEnd;

  if (literalEnd === 0 || /\s/.test(domain.slice(0, literalEnd))) {
    end = domain.search(HOST_END);
  }

  if (end === -1) {
    end = domain.length;
  }

  return {
    before: front.slice(0, start),
    user: front.slice(start),
    host: domain.slice(0, end),
    after: domain.slice(end),
  };
}
