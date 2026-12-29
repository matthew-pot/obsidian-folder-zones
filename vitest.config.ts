import { defineConfig } from "vitest/config";
import { viteWasm } from "./scripts/wasm-plugin.mjs";

export default defineConfig({
  // Obsidian の window に当たるもの
  define: { window: "globalThis" },
  plugins: [viteWasm as never],
  test: { include: ["tests/**/*.test.ts"], testTimeout: 60000 },
});
