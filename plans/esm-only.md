# Plan: ship ESM only

Ship Lifecycleion as ESM only, as Unirend does (`format: ['esm']`), but with a `default`
condition on each `exports` entry, which Unirend's lack: its entries hold only `types` and
`import`, which Node's CommonJS resolver skips, so `require('unirend/...')` fails with
`ERR_PACKAGE_PATH_NOT_EXPORTED` before the module loads.

## Why

- One build per entry point instead of two. Today `tsup.config.ts` builds
  `format: ['cjs', 'esm']`, so an app that both `import`s and `require`s Lifecycleion
  loads two copies of every internal module, and two copies of its external dependencies'
  builds (`tldts` has `dist/cjs` and `dist/es6`).
- That dual load is what keeps the shared state honest today: the `globalThis` slots
  under `Symbol.for` keys (`sharedGlobal`, `SharedSlot`, sink-failure routing) and the
  domain-utils caches, which are shared only by copies that resolved the same `tldts`
  and `tr46` (`sharedGlobalPerDependencies`). A CommonJS copy calls the CommonJS builds
  of those packages and keeps caches of its own. ESM only removes that case.
- `engines.node` is already `>=25`, where `require()` of an ES module works unflagged
  (Node 20.19+ / 22.12+), as it does in Bun. A CommonJS caller can still `require()`
  Lifecycleion, as long as no module it loads uses top-level `await`.

## Changes

1. `tsup.config.ts`: `format: ['esm']`. Keep `splitting: false` - each entry point still
   gets its own copy of the internal modules, so the `globalThis` slots stay.
2. `package.json`:
   - Drop `main: ./dist/index.cjs`; point `main` at `./dist/index.js` (or drop it, as
     Unirend does) and keep `module` / `types`.
   - In each of the 40 `exports` entries, replace the `require` condition with a
     `default` one pointing at the same ESM file as `import`, so CommonJS callers resolve
     the entry and load it through `require(esm)`:
     `{ "types": "./dist/x.d.ts", "import": "./dist/x.js", "default": "./dist/x.js" }`.
     `default` goes last, as Node reads conditions in order.
3. Check that no published module uses top-level `await`, so `require(esm)` keeps
   working for CommonJS callers. Add a test, run against the packed package, that
   `require()`s every public subpath by its package name (`lifecycleion/arrays`, ...)
   from a CommonJS file, so it goes through the `exports` map rather than file paths,
   and does the same with `import`. Each subpath loads. The root, `lifecycleion`,
   resolves and then throws its own error pointing callers at the subpaths
   (`src/index.ts`): the test expects that error through both loaders, so a root that
   fails to resolve (`ERR_PACKAGE_PATH_NOT_EXPORTED`) or stops throwing fails it.
4. Docs: README install section and `docs/*` import notes say ESM only, and that
   `require()` works through Node's `require(esm)`.
5. Comments that name "CommonJS and ESM" copies (`shared-global.ts`, `domain-utils.ts`,
   the bundle-isolation tests) describe the copies that remain: one per entry point.
6. `changelog.md`: **BREAKING:** ESM only; no `.cjs` builds. `require()` works on
   Node >= 20.19 / 22.12 and Bun through `require(esm)`.

## Open questions

- Keep `sharedGlobalPerDependencies` after the switch? It still covers a nested install
  of another `tldts` or `tr46`, which is rare; dropping it would leave the release key
  alone.
- Release: with the other breaking changes in the next minor (0.2.0), or on its own.
