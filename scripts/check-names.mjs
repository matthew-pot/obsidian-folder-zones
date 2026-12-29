// 公開物に、使わないと決めた呼び名が入っていないかを確かめる。違反があれば終了コード1。
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";

// この検査自身が違反にならないよう、組み立てて作る
const w = ["p", "a", "r", "a"];
const patterns = [
  new RegExp(`\\b${w.join("\\.?")}\\b`, "gi"),
  new RegExp(`${w.join("")}_`, "gi"),
  new RegExp(`${w.join("")}(fs|db|search)`, "gi"),
  new RegExp(["法", "メソッド", "方式"].map((x) => `パラ${x}`).join("|"), "g"),
];
// 依存ライブラリのコードに含まれるもの。前後の文字ごと確かめて足す
const allowed = [];
// スペイン語とポルトガル語では、同じつづりの前置詞をふつうに使う。小文字と文頭の形だけを通す
const PREPOSITION = /^(src\/locales\/(es|pt-BR)\.ts|README\.(es|pt-BR)\.md|main\.js)$/;
const isPreposition = (f, s) => PREPOSITION.test(f) && s.slice(1) === w.slice(1).join("") && s[0].toLowerCase() === w[0];

// 手法の名前として使ってよいのは、短い説明の1か所と、README の商標の断り書きだけ（大文字だけの形に限る）
const NAME = w.join("").toUpperCase();
const lineAt = (text, i) => text.slice(text.lastIndexOf("\n", i) + 1, (text.indexOf("\n", i) + 1 || text.length + 1) - 1);
const isNotice = (f, s, line) => s === NAME && line.split(NAME).length === 2 && (/^(manifest|package)\.json$/.test(f) ? line.includes(`"description": `) && line.includes(`by the ${NAME} method`) : /^README(\.[\w-]+)?\.md$/.test(f) && line.startsWith(NAME) && line.includes("Forte Labs, LLC"));

const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" }).split("\n").filter(Boolean);
const files = [...new Set([...listed.filter((f) => f !== "package-lock.json"), "main.js"])].filter((f) => existsSync(f));
let bad = 0;
for (const f of files) {
  const text = readFileSync(f, "utf8");
  for (const re of patterns) for (const m of text.matchAll(re)) {
    const around = text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30).replace(/\s+/g, " ");
    if (isPreposition(f, m[0]) || isNotice(f, m[0], lineAt(text, m.index))) continue;
    if (allowed.some((a) => around.includes(a))) continue;
    bad++;
    console.log(`${f}:${text.slice(0, m.index).split("\n").length}  ${around}`);
  }
}
console.log(bad === 0 ? `OK（${files.length}ファイル）` : `${bad}件の違反`);
process.exit(bad === 0 ? 0 : 1);
