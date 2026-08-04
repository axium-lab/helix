import { defineConfig } from 'tsup';

// One entry per subpath declared in package.json#exports. The common directory
// across entries is src/, so the structure is preserved in dist/ and the
// `exports` paths (./core, ./dialects, ./transports) line up with no rewriting.
const entry = [
  'src/index.ts',
  'src/core/index.ts',
  'src/dialects/index.ts',
  'src/transports/index.ts',
];

// No runtime dependencies: provider SDKs are pulled in via `import type` only
// (devDependencies), so there is nothing to mark as external.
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
    dts: false,
    target: 'es2022',
    splitting: false,
    clean: false,
    sourcemap: true,
  },
]);
