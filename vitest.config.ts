import { defineConfig } from 'vitest/config';
import { loadEnv } from 'vite';

export default defineConfig(({ mode }) => ({
  test: {
    environment: 'node',
    include: [
      'tests/unit/**/*.test.ts',
      'tests/mock/**/*.test.ts',
      'tests/integration/**/*.test.ts',
    ],
    // old_code/ is v0.1, frozen for reference: never compiled, never tested.
    exclude: ['old_code/**', 'node_modules/**', 'dist/**'],
    // Fails any unit test that reaches the network. The mock and integration tiers
    // are unaffected — see the file for why this exists.
    setupFiles: ['tests/setup/no-network.ts'],
    env: loadEnv(mode, process.cwd(), ''),
  },
}));
