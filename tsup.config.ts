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
 * No `external` list, and that is the point: the package has **zero runtime
 * dependencies**. The provider SDKs are devDependencies pulled in through
 * `import type` only, so `verbatimModuleSyntax` erases them at compile time and
 * nothing of theirs survives into `dist/`.
 *
 * `scripts/check-dist.mjs` runs after this and fails the build if any of it leaks
 * into the emitted `.d.ts` — which would quietly turn a devDependency into a peer
 * dependency for every consumer.
 */
export default defineConfig([
  {
    entry,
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
