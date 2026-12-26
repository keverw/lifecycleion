/** The first space or punctuation a hostname does not hold. */
const HOST_END = /(?![._*-])[\s\p{P}\p{Sm}]/u;

/**
 * Split a value holding an `@` into the text before the last one, the hostname after it and
 * whatever follows the hostname, such as a display name.
 *
 * The hostname is a bracketed address literal, or everything up to {@link HOST_END}. `*`
 * counts as part of it, so an address that is already masked keeps its shape. Found by where
 * it ends, since matching all of it runs a regex engine out of stack on a very long one.
 */
export function splitEmail(value: string): {
  user: string;
  host: string;
  rest: string;
} {
  const at = value.lastIndexOf('@');
  const domain = value.slice(at + 1);
  const literalEnd = domain.startsWith('[') ? domain.indexOf(']') + 1 : 0;
  let end = literalEnd;

  if (literalEnd === 0 || /\s/.test(domain.slice(0, literalEnd))) {
    end = domain.search(HOST_END);
  }

  if (end === -1) {
    end = domain.length;
  }

  return {
    user: value.slice(0, at),
    host: domain.slice(0, end),
    rest: domain.slice(end),
  };
}
