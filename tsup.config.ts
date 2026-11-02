import { defineConfig } from 'tsup';

/**
 * One entry per subpath declared in `package.json#exports`.
 *
 * The common directory across entries is `src/`, so the structure is preserved in
 * `dist/` and the export paths (`./core`, `./dialects`, `./transports`) line up
 * with no rewriting.
 *
 * `sdk/` has no entry of its own: it is re-exported from the root, and a consumer
 * importing the ergonomic layer is importing the package, not a corner of it.
 */
const entry = [
  'src/index.ts',
  'src/core/index.ts',
  'src/dialects/index.ts',
  'src/transports/index.ts',
];

/**
 * The one entry that must not be bundled.
 *
 * The package has **no required runtime dependencies**. The provider SDKs are
 * devDependencies pulled in through `import type` only, so `verbatimModuleSyntax`
 * erases them and nothing of theirs survives into `dist/`.
 *
 * `@google-cloud/storage` is the exception: it is a real `optionalDependency`,
 * loaded by a dynamic `import()` in `src/transports/google/enterprise-files.ts` to back
 * files on Gemini Enterprise. Left to itself, tsup follows that `import()` and inlines
 * the whole library — measured at **1.9 MB** in `transports/index.js`, shipped to
 * every consumer including those who only use OpenAI. Marking it external keeps
 * the `import()` a runtime lookup, which is what makes "optional" mean anything:
 * it resolves when installed, and throws a message naming the fix when not.
 *
 * `scripts/check-dist.mjs` runs after this and fails the build if it reaches the
 * emitted `.d.ts` — which would quietly make it required for everyone.
 */
const external = ['@google-cloud/storage'];

export default defineConfig([
  {
    entry,
    external,
    format: ['esm'],
    outDir: 'dist/esm',
    dts: true,
    target: 'es2022',
    splitting: false,
    clean: true,
    sourcemap: true,
  },
  {
    entry,
    external,
    format: ['cjs'],
    outDir: 'dist/cjs',
    // Types are emitted once, by the ESM build; both `exports` conditions point at
    // the same `.d.ts`.
    dts: false,
    target: 'es2022',
    splitting: false,
    clean: false,
    sourcemap: true,
  },
]);
