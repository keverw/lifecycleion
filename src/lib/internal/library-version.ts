/** Replaced by the build with the package's version; absent when run from source. */
declare const LIFECYCLEION_BUILD_VERSION: string | undefined;

/**
 * The release this copy of the library is, from `package.json` at build time, or
 * `'source'` when run from the source tree. For state shared on `globalThis` that only
 * copies of one release may share (see `sharedGlobal`): a cache of what this release's code
 * computes, which another release's code may compute differently with no change of shape.
 */
export const LIBRARY_VERSION: string =
  typeof LIFECYCLEION_BUILD_VERSION === 'string'
    ? LIFECYCLEION_BUILD_VERSION
    : 'source';
