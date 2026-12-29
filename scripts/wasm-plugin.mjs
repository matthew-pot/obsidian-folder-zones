// WASM を gzip + base64 の文字列として main.js に埋め込む（配布物は main.js の1本だけのため）
import { readFileSync } from "fs";
import { gzipSync } from "zlib";
import { resolve } from "path";

export const aliases = {
  "wasm:sqlite": resolve("node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm"),
  "wasm:zstd": resolve("node_modules/@bokuweb/zstd-wasm/dist/web/zstd.wasm"),
};
const pack = (path) => `export default ${JSON.stringify(gzipSync(readFileSync(path), { level: 9 }).toString("base64"))};`;

export const esbuildWasm = {
  name: "wasm",
  setup(build) {
    build.onResolve({ filter: /^wasm:/ }, (a) => ({ path: aliases[a.path], namespace: "wasm-gz" }));
    build.onLoad({ filter: /.*/, namespace: "wasm-gz" }, (a) => ({ contents: pack(a.path), loader: "js" }));
    build.onResolve({ filter: /^zstd-module$/ }, () => ({ path: resolve("node_modules/@bokuweb/zstd-wasm/dist/web/module.js") }));
  },
};
export const viteWasm = {
  name: "wasm",
  enforce: "pre",
  resolveId(id) {
    if (id.startsWith("wasm:")) return "\0" + id;
    if (id === "zstd-module") return resolve("node_modules/@bokuweb/zstd-wasm/dist/web/module.js");
    if (id === "@bokuweb/zstd-wasm") return resolve("node_modules/@bokuweb/zstd-wasm/dist/web/index.web.js");
    if (id === "@sqlite.org/sqlite-wasm") return resolve("node_modules/@sqlite.org/sqlite-wasm/dist/index.mjs");
  },
  load(id) {
    if (id.startsWith("\0wasm:")) return pack(aliases[id.slice(1)]);
  },
};
