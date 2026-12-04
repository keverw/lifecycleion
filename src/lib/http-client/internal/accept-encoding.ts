/** The encodings NodeAdapter asks for and decodes, as `fetch` asks for them. */
export const ACCEPTED_CONTENT_ENCODINGS = 'gzip, deflate, br';

/**
 * The `Accept-Encoding` NodeAdapter sends for a request that sets none, and MockAdapter
 * hands a route for one, so a route that picks a representation by it sees what a server
 * would. A `Range` request asks for `identity`, as the Fetch standard has it: the range
 * is of the bytes as stored, and a server that serves ranges of a precompressed file
 * would answer with a slice of a gzip stream that cannot be decoded. `br` only over
 * https, as browsers offer it. `headerNames` are the request's, lowercased.
 */
export function defaultAcceptEncoding(
  headerNames: readonly string[],
  isHTTPS: boolean,
): string {
  if (headerNames.includes('range')) {
    return 'identity';
  }

  return isHTTPS ? ACCEPTED_CONTENT_ENCODINGS : 'gzip, deflate';
}
