import { defineConfig } from "vitest/config";
import { viteWasm } from "./scripts/wasm-plugin.mjs";

export default defineConfig({
  plugins: [viteWasm as never],
  test: { include: ["tests/**/*.test.ts"], testTimeout: 60000 },
});
