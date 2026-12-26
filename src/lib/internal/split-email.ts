/**
 * What can end a hostname: a space, punctuation or a math symbol. All of them but the few a
 * hostname can hold, which are the ASCII `.`, `-` and `_`, the forms of a dot and hyphen that
 * an internationalized name may be typed with, and the marks some scripts write inside a word,
 * such as the Catalan `·`.
 */
const HOST_END = /(?![._\-．。｡－﹣＿‐‑·\u0387・･׳״་])[\s\p{P}\p{Sm}`^$]/gu;

/**
 * Split a value holding an `@` into the text before the last one, the hostname after it and
 * whatever follows the hostname, such as a display name.
 *
 * The hostname is a bracketed address literal, or everything up to the first
 * {@link HOST_END}. An address that was masked before has mask characters in it, which are
 * part of the hostname in every label but the last: a mask leaves that one readable, so there
 * they separate the hostname from other text. A name of one label is masked, but it is read the
 * same way, so masking it again hides more of it.
 *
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
  const end =
    literalEnd === 0 || /\s/.test(domain.slice(0, literalEnd))
      ? findHostEnd(domain, maskChar)
      : literalEnd;

  return {
    user: value.slice(0, at),
    host: domain.slice(0, end),
    rest: domain.slice(end),
  };
}

/** Where the hostname `domain` starts with ends. See {@link splitEmail}. */
function findHostEnd(domain: string, maskChar: string | null): number {
  const masks = ['*', '•'];

  if (maskChar !== null && maskChar.trim() !== '') {
    masks.push(maskChar);
  }

  let end = domain.length;
  // Where the last label's first mask character is, if it has one.
  let lastLabelMask = -1;
  let maskEnd = 0;

  for (const { index } of domain.matchAll(HOST_END)) {
    if (index < maskEnd) {
      continue;
    }

    const mask = masks.find((text) => domain.startsWith(text, index));

    if (mask === undefined) {
      end = index;

      break;
    }

    if (lastLabelMask === -1 || hasLabelBetween(domain, maskEnd, index)) {
      lastLabelMask = index;
    }

    maskEnd = index + mask.length;
  }

  return lastLabelMask === -1 || hasLabelBetween(domain, maskEnd, end)
    ? end
    : lastLabelMask;
}

/** Whether a new label starts between the two positions: a dot, and then more than dots. */
function hasLabelBetween(domain: string, start: number, end: number): boolean {
  return /\.[^.]/.test(domain.slice(start, end));
}
