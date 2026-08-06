import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { loadEnv } from 'vite';

export default defineConfig(({ mode }) => ({
  resolve: {
    alias: {
      // Lets a test import the published specifier and still exercise the working
      // tree. Without it the name would resolve through `exports` to `dist/`, so a
      // test could pass against a stale build — or fail before one exists.
      '@axium-lab/helix': fileURLToPath(
        new URL('./src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    include: [
      'tests/unit/**/*.test.ts',
      'tests/mock/**/*.test.ts',
      'tests/integration/**/*.test.ts',
      // Opt-in twice over: this tier skips itself unless HELIX_MANUAL=1, which
      // only `npm run test:manual` sets. Listed here because a path passed to
      // `vitest run` filters these patterns rather than adding to them.
      'tests/manual/**/*.test.ts',
    ],
    // old_code/ is v0.1, frozen for reference: never compiled, never tested.
    exclude: ['old_code/**', 'node_modules/**', 'dist/**'],
    // Fails any unit test that reaches the network. The mock and integration tiers
    // are unaffected — see the file for why this exists.
    setupFiles: ['tests/setup/no-network.ts'],
    env: loadEnv(mode, process.cwd(), ''),
  },
}));
