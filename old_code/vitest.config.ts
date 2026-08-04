import { defineConfig } from "vitest/config";
import { loadEnv } from "vite";

export default defineConfig(({ mode }) => ({
  test: {
    environment: "node",
    include: [
      "tests/unit/**/*.test.ts",
      "tests/mock-server/**/*.test.ts",
      "tests/integration/**/*.test.ts",
    ],
    // old_code/ es la v0.1 congelada como referencia durante el refactor.
    // No se compila ni se testea; se consulta. Ver README.md.
    exclude: ["old_code/**", "node_modules/**", "dist/**"],
    env: loadEnv(mode, process.cwd(), ""),
  },
}));
