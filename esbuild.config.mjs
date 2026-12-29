import esbuild from "esbuild";
import { readFileSync } from "fs";
import { builtinModules } from "module";
import { esbuildWasm } from "./scripts/wasm-plugin.mjs";

const prod = process.argv[2] === "production";
const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...builtinModules],
  format: "cjs",
  platform: "browser",
  conditions: ["browser"],
  target: "es2021",
  logLevel: "info",
  sourcemap: false,
  treeShaking: true,
  define: { "import.meta.url": '"file:///"' },
  outfile: "main.js",
  minify: prod,
  // 同梱するライブラリの著作権表示は、配布する main.js の中にも必要
  banner: { js: `/*\n${readFileSync("THIRD-PARTY-NOTICES.md", "utf8").trim()}\n*/` },
  charset: "utf8",
  plugins: [esbuildWasm],
});
if (prod || process.argv[2] === "once") {
  await context.rebuild();
  process.exit(0);
} else await context.watch();
