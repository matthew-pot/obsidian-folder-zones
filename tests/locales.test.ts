import { existsSync, readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { LOCALES, pickLocale, render, type Key, type Locale } from "../src/locales";
import { zoneFromName } from "../src/service/setup";

const keys = Object.keys(LOCALES.en) as Key[];
const names = (s: string): string[] => [...new Set([...s.matchAll(/\{(\w+)[^{}]*\}/g)].map((m) => m[1] ?? ""))].sort();
const FORMS: Record<Locale, number> = { en: 2, ja: 0, "zh-CN": 0, "zh-TW": 0, ko: 0, de: 2, fr: 2, es: 2, "pt-BR": 2, ru: 3, uk: 3 };
const README: Record<Locale, string> = { en: "README.md", ja: "README.ja.md", "zh-CN": "README.zh-CN.md", "zh-TW": "README.zh-TW.md", ko: "README.ko.md", de: "README.de.md", fr: "README.fr.md", es: "README.es.md", "pt-BR": "README.pt-BR.md", ru: "README.ru.md", uk: "README.uk.md" };
/** どの言語でも、そのまま残すつづり */
const LITERAL = /folderzones_|_folder-zones\/?|<{7}|={7}|>{7}|PROV-JSON|YAML|ISO 8601|Folder Zones|Unsorted|200|Git|#\{\w+\}/g;

describe("表示の言語", () => {
  it("Obsidian の言語から選び、無い言語は英語にする", () => {
    const got = ["en", "en-GB", "ja", "zh", "zh-TW", "zh-Hant", "zh_CN", "pt", "pt-BR", "es", "es-419", "ru", "uk", "ko", "de", "fr", "it", ""].map(pickLocale);
    expect(got).toEqual(["en", "en", "ja", "zh-CN", "zh-TW", "zh-TW", "zh-CN", "pt-BR", "pt-BR", "es", "es", "ru", "uk", "ko", "de", "fr", "en", "en"]);
  });
  it("数に合う形を選ぶ", () => {
    const en = (n: number): string => render("{n} {n|note|notes}", { n }, "en");
    expect([0, 1, 2].map(en)).toEqual(["0 notes", "1 note", "2 notes"]);
    const ru = (n: number): string => render("{n|a|b|c}", { n }, "ru");
    expect([1, 2, 5, 11, 21, 22, 25, 0].map(ru).join("")).toBe("abccabcc");
    expect(render("{n|un|des}", { n: 0 }, "fr")).toBe("un");
    expect(render("{a} {b}", { a: "{b}" }, "en")).toBe("{b} {b}");
  });
  for (const [locale, texts] of Object.entries(LOCALES) as [Locale, Record<Key, string>][]) {
    it(`${locale}：鍵、差し込み、複数形、固定のつづりがそろっている`, () => {
      expect(Object.keys(texts)).toEqual(keys);
      const bad: string[] = [];
      for (const k of keys) {
        const [s, base] = [texts[k], LOCALES.en[k]];
        if (!s.trim()) bad.push(`${k}: 空`);
        if (names(s).join() !== names(base).join()) bad.push(`${k}: 差し込みが違う ${s}`);
        for (const m of s.matchAll(/\{\w+((?:\|[^{}]*)+)\}/g)) if ((m[1] ?? "").split("|").length - 1 !== FORMS[locale]) bad.push(`${k}: 形の数 ${s}`);
        if (/…|\.\.\./.test(s)) bad.push(`${k}: 省略記号`);
        if (locale !== "ja" && /[\u3040-\u30ff]/.test(s)) bad.push(`${k}: かな ${s}`);
        const lit = (x: string): string => [...new Set(x.match(LITERAL) ?? [])].sort().join();
        if (locale !== "ja" && lit(s) !== lit(base)) bad.push(`${k}: 固定のつづり ${lit(base)} / ${lit(s)}`);
        if (locale !== "ja" && locale !== "en" && s === base && base.length > 24) bad.push(`${k}: 英語のまま`);
      }
      expect(bad).toEqual([]);
    });
    it(`${locale}：README の作りが英語版と同じ`, () => {
      const shape = (f: string): unknown => {
        const s = readFileSync(f, "utf8");
        return { heads: (s.match(/^#+ /gm) ?? []).join(""), items: s.match(/^- /gm)?.length, rows: s.match(/^\|/gm)?.length, fences: s.match(/^```/gm)?.length, langs: s.split("\n")[0]?.split(" | ").length, self: /\*\*(.+?)\*\*/.exec(s.split("\n")[0] ?? "")?.length };
      };
      expect(shape(README[locale])).toEqual(shape("README.md"));
    });
    it(`${locale}：README の名前、コード、リンクが正しい`, () => {
      const code = (f: string): string[] => [...new Set(readFileSync(f, "utf8").match(/`[^`\n]+`/g) ?? [])].sort();
      const text = readFileSync(README[locale], "utf8");
      expect(text).toContain(texts["cmd.tree"]);
      expect(code(README[locale])).toEqual(code("README.md"));
      const links = (body: string): string[] => [...body.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1] ?? "");
      const web = (body: string): string[] => links(body).filter((f) => f.startsWith("https://"));
      expect(links(text).filter((f) => !f.startsWith("https://") && !existsSync(f))).toEqual([]);
      expect(web(text)).toEqual(web(readFileSync("README.md", "utf8")));
      expect(Object.values(README).filter((f) => f !== README[locale] && !text.split("\n")[0]?.includes(`(${f})`))).toEqual([]);
      expect(text.trim().split("\n").at(-1)).toContain("Forte Labs, LLC");
    });
  }
  it("よくある親フォルダの名前を、対応している言語で見分ける", () => {
    expect(["1. Projects", "Bereiche", "Áreas", "Ресурсы", "Проєкти", "归档", "專案", "프로젝트", "03_領域", "Archive"].map(zoneFromName)).toEqual(["projects", "areas", "areas", "resources", "projects", "archives", "projects", "projects", "areas", "archives"]);
    expect(["Archivos", "Notes", "2026"].map(zoneFromName)).toEqual([null, null, null]);
  });
});
