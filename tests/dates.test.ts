import { describe, expect, it } from "vitest";
import { DATE_FORMATS, dateStyle, formatDay, formatMonth, isoDay, type DateFormat, type DateStyle } from "../src/core/dates";

const at = new Date(2026, 1, 3, 23, 30).getTime();
const plain = (s: string): string => s.replace(/\u00a0/g, " ");

describe("日付の書き方", () => {
  it("表示言語で並びと区切りを決める", () => {
    const by = (list: string): string[] => [...new Set(list.split(" ").map((l) => dateStyle(l)))];
    expect(by("en en-US en_us")).toEqual(["us"]);
    expect(by("ja ko zh zh-TW zh-CN mn sv lt hu fa fa-IR")).toEqual(["iso"]);
    expect(by("be bg da de fi he ka lv no pl pl_PL ro ru sq tr uk")).toEqual(["dot"]);
    expect(by("cs sk")).toEqual(["dotsp"]);
    expect(by("sr")).toEqual(["dotend"]);
    expect(by("nl")).toEqual(["dash"]);
    expect(by("en-GB am ar bn ca el es fr ga gl id it kab km ms ne pt pt-BR sa si ta th uz vi")).toEqual(["uk"]);
  });
  it("区切りは Intl がその言語で書くものと同じ", () => {
    for (const l of "be bg da de fi he ka lv no pl ro ru sq tr uk nl fr es it pt el ca en-GB en".split(" ")) {
      const intl = new Intl.DateTimeFormat(`${l}-u-nu-latn-ca-gregory`, { year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
      expect(formatDay(at, dateStyle(l)), l).toBe(plain(intl).replace(/(2026).*$/, "$1"));
    }
    for (const l of ["cs", "sk", "sr"]) expect(plain(formatDay(at, dateStyle(l))), l).toBe(plain(new Intl.DateTimeFormat(l, { year: "numeric", month: "numeric", day: "numeric" }).format(at)));
  });
  it("設定で選んだ形式を言語より優先する。知らない値は言語に合わせる", () => {
    for (const l of ["ja", "en", "de"]) for (const f of DATE_FORMATS) if (f !== "auto") expect(dateStyle(l, f)).toBe(f);
    expect(dateStyle("ja", "auto")).toBe("iso");
    expect(dateStyle("ja", "other" as DateFormat)).toBe("iso");
  });
  it("日付と年月を書く", () => {
    const want: Record<DateStyle, [string, string]> = {
      us: ["02/03/2026", "12/2026"], uk: ["03/02/2026", "12/2026"], dot: ["03.02.2026", "12.2026"], dotsp: ["3.\u00a02.\u00a02026", "12/2026"],
      dotend: ["3.\u00a02.\u00a02026.", "12.2026."], dash: ["03-02-2026", "12-2026"], iso: ["2026-02-03", "2026-12"],
    };
    for (const [s, [d, m]] of Object.entries(want) as [DateStyle, [string, string]][]) {
      expect(formatDay(at, s)).toBe(d);
      expect(formatMonth("2026-12", s)).toBe(m);
      expect(formatMonth("", s)).toBe("");
    }
    expect(isoDay(at)).toBe("2026-02-03");
  });
});
