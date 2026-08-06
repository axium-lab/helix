import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { loadEnv } from 'vite';

/**
 * The manual tier is a *mode*, not another directory in the run.
 *
 * With `HELIX_MANUAL=1` the run contains `tests/manual/` and nothing else; without
 * it those files are not collected at all. So `npm test` — and any CI that calls
 * it — cannot reach a scratchpad that spends money, and a positional argument
 * (`npm run test:manual -- structured-output`) filters within the tier instead of
 * competing with a hardcoded path.
 */
const MANUAL = process.env.HELIX_MANUAL === '1';

const CI_TIERS = [
  'tests/unit/**/*.test.ts',
  'tests/mock/**/*.test.ts',
  'tests/integration/**/*.test.ts',
];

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
    include: MANUAL ? ['tests/manual/**/*.test.ts'] : CI_TIERS,
    // old_code/ is v0.1, frozen for reference: never compiled, never tested.
    exclude: ['old_code/**', 'node_modules/**', 'dist/**'],
    // Fails any unit test that reaches the network. The mock and integration tiers
    // are unaffected — see the file for why this exists.
    setupFiles: ['tests/setup/no-network.ts'],
    env: loadEnv(mode, process.cwd(), ''),
  },
}));
