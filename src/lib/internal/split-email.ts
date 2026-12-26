/**
 * What ends a hostname: a space, punctuation, a math symbol, or a control or other invisible
 * character. All of them but the few a hostname can hold, which are the ASCII `.`, `-` and `_`,
 * the forms of a dot and hyphen that an internationalized name may be typed with, the marks
 * some scripts write inside a word, such as the Catalan `·`, and the zero-width joiners.
 *
 * A mask character ends one too, so masking an address again hides more of it. Text after the
 * hostname can follow the same character, and telling the two apart would leave some readable.
 */
const HOST_END =
  /(?![._\-．。｡－﹣＿‐‑·\u0387・･׳״་\u200c\u200d])[\s\p{P}\p{Sm}\p{Cc}\p{Cf}`^$]/u;

/**
 * Split a value holding an `@` into the text before the last one, the hostname after it and
 * whatever follows the hostname, such as a display name.
 *
 * The hostname is a bracketed address literal, or everything up to {@link HOST_END}. Found by
 * where it ends, since matching all of it runs a regex engine out of stack on a very long one.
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
