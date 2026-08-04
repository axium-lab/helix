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
    env: loadEnv(mode, process.cwd(), ''),
  },
}));
