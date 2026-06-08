import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm"],
    dts: true,
    outDir: "dist/esm",
    clean: false,
    splitting: false,
    target: "es2022",
    external: ["openai"],
  },
  {
    entry: ["src/index.ts"],
    format: ["cjs"],
    dts: false,
    outDir: "dist/cjs",
    clean: false,
    splitting: false,
    target: "es2022",
    external: ["openai"],
  },
]);
