/**
 * What can end a hostname: a space, punctuation or a math symbol. All of them but the few a
 * hostname can hold, which are the ASCII `.`, `-` and `_`, the forms of a dot and hyphen that
 * an internationalized name may be typed with, and the marks some scripts write inside a word,
 * such as the Catalan `·`. `*` and `•` are left out too, for an address that is already masked.
 */
const HOST_END = /(?![._\-*•．。｡－﹣＿‐‑·\u0387・･׳״་])[\s\p{P}\p{Sm}`^$]/gu;

/**
 * Split a value holding an `@` into the text before the last one, the hostname after it and
 * whatever follows the hostname, such as a display name.
 *
 * The hostname is a bracketed address literal, or everything up to the first
 * {@link HOST_END} that is not part of `maskChar`, which an address masked before can hold.
 * Found by where it ends, since matching all of it runs a regex engine out of stack on a very
 * long one.
 */
export function splitEmail(
  value: string,
  maskChar: string | null,
): {
  user: string;
  host: string;
  rest: string;
} {
  const at = value.lastIndexOf('@');
  const domain = value.slice(at + 1);
  const literalEnd = domain.startsWith('[') ? domain.indexOf(']') + 1 : 0;
  let end = literalEnd;

  if (literalEnd === 0 || /\s/.test(domain.slice(0, literalEnd))) {
    end = domain.length;

    for (const { 0: separator, index } of domain.matchAll(HOST_END)) {
      if (/\s/.test(separator) || maskChar?.includes(separator) !== true) {
        end = index;

        break;
      }
    }
  }

  return {
    user: value.slice(0, at),
    host: domain.slice(0, end),
    rest: domain.slice(end),
  };
}
