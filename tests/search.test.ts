import { describe, expect, it } from "vitest";
import { order, spread, teamDraft, verdict, type Candidate } from "../src/search/rank";
import { parseQuery } from "../src/search/query";
import { Searcher } from "../src/search/searcher";
import { indexText, matchExpr, snippet } from "../src/search/tokenize";
import { freeze, unfreeze } from "../src/service/archive";
import { plan, run } from "../src/service/moves";
import { Clock, Rng } from "./helpers";
import { vault, type Vault } from "./memhost";

const blobs = () => {
  const m = new Map<string, Uint8Array>();
  return { get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: Uint8Array) => void m.set(k, v) };
};
async function zone(v: Vault, p: string, z: "projects" | "areas" | "resources" | "archives" | "unsorted"): Promise<void> {
  v.z.scan();
  const it = v.z.itemAt(p);
  if (!it) throw new Error(p);
  const r = await run(v.z, plan(v.z, it, { to: "zone", zone: z }), { gate: { lease_until: v.clock.now() + 1e9, exit_criteria: "x" }, outcome: "DONE" });
  if (!r.ok) throw new Error(r.reason.code);
}

describe("区切り", () => {
  it("日本語は2文字ずつ、末尾の1文字も入れる", () => {
    expect(indexText("猫が好き SQLite3")).toBe("猫が が好 好き き sqlite3");
    expect(indexText("ＡＢＣ検索ｶﾅ")).toBe("abc 検索 索カ カナ ナ");
    expect(matchExpr("猫")).toBe('"猫" *');
    expect(matchExpr("基盤 note")).toBe('"基盤" * AND "note" *');
    expect(matchExpr("検索sql")).toBe('"検索 索 sql" *');
    expect(matchExpr('"" *')).toBeNull();
  });
  it("演算子を読む", () => {
    expect(parseQuery("in:archive state:project as-of:2026-02 foo bar")).toMatchObject({ archive: true, states: ["PROJECT"], text: "foo bar", asOf: new Date(2026, 2, 1).getTime() - 1 });
    expect(parseQuery("as-of:2026-13 in:x").text).toBe("as-of:2026-13 in:x");
  });
  it("一致した所を抜き出す", () => {
    expect(snippet("alpha beta gamma", "beta")).toEqual({ before: "alpha ", hit: "beta", after: " gamma" });
  });
});
describe("順位", () => {
  const c = (key: string, rank: number, state: Candidate["state"], near = 0): Candidate => ({ key, rank, exact: false, state, near });
  it("係数は、そのまま何位分の差かになる（§9）", () => {
    // Project が1位の Resource を上回れるのは4位まで
    expect(order([c("r", 1, "RESOURCE"), c("p", 4, "PROJECT")])).toEqual(["p", "r"]);
    expect(order([c("r", 1, "RESOURCE"), c("p", 5, "PROJECT")])).toEqual(["r", "p"]);
    // 文脈内の Project が1位の INBOX を上回れるのは10位まで
    expect(order([c("i", 1, "INBOX"), c("p", 10, "PROJECT", 5)])).toEqual(["p", "i"]);
    expect(order([c("i", 1, "INBOX"), c("p", 11, "PROJECT", 5)])).toEqual(["i", "p"]);
    expect(order([c("p", 1, "PROJECT"), { ...c("x", 90, "INBOX"), exact: true }])[0]).toBe("x");
  });
  it("混ぜた一覧は同じ日に同じ並びで、両方の結果を漏らさない", () => {
    const d = teamDraft(["a", "b", "c"], ["c", "a", "d"], "q/day");
    expect(d.keys.slice().sort()).toEqual(["a", "b", "c", "d"]);
    expect(teamDraft(["a", "b", "c"], ["c", "a", "d"], "q/day").keys).toEqual(d.keys);
    expect([verdict(40, 40), verdict(45, 45), verdict(60, 30)]).toEqual([null, "none", "A"]);
  });
  it("起点から遠いほど値が小さい", () => {
    const g: Record<string, string[]> = { a: ["b"], b: ["a", "c"], c: ["b", "d"], d: ["c"] };
    const p = spread(["a"], (x) => g[x] ?? []);
    expect((p.get("a") ?? 0) > (p.get("c") ?? 0) && (p.get("c") ?? 0) > (p.get("d") ?? 0)).toBe(true);
  });
});
describe("索引と検索", () => {
  it("どの長さの検索語でも、全文の走査と同じ集合が見つかる", async () => {
    const v = await vault(new Clock(), new Rng(1));
    const rng = new Rng(2);
    const chars = [..."知識基盤猫の図書館データを検索する記録ノート"];
    const texts = new Map<string, string>();
    for (let i = 0; i < 300; i++) {
      const t = Array.from({ length: 12 }, () => rng.pick(chars)).join("");
      texts.set(`n${i}.md`, t);
      v.host.put(`n${i}.md`, t);
    }
    v.z.scan();
    const s = new Searcher(v.z, blobs());
    await s.open();
    await s.sync();
    for (let i = 0; i < 60; i++) {
      const t = texts.get(`n${rng.int(300)}.md`) ?? "";
      const at = rng.int(9);
      const q = t.slice(at, at + 1 + rng.int(3));
      const want = [...texts].filter(([, x]) => x.includes(q)).map(([p]) => p).sort();
      expect(s.search(q, null, 1000).hits.map((h) => h.item.path).sort(), q).toEqual(want);
    }
  });
  it("アーカイブは演算子を付けたときだけ出て、当時の版で探せる", async () => {
    const v = await vault(new Clock(), new Rng(3));
    const store = blobs();
    v.host.put("Trip/plan.md", "visit the lighthouse [[guide]]");
    v.host.put("guide.md", "ferry timetable");
    await zone(v, "guide.md", "resources");
    await zone(v, "Trip", "projects");
    await zone(v, "Trip", "archives");
    const s = new Searcher(v.z, store);
    await s.open();
    await s.sync();
    const paths = (q: string): string[] => s.search(q, null).hits.map((h) => h.item.path);
    expect(paths("lighthouse")).toEqual([]);
    expect(paths("lighthouse in:archive")).toEqual(["Trip/plan.md"]);
    v.clock.t += 1000;
    v.host.put("guide.md", v.host.text("guide.md").replace("ferry", "train"));
    await s.sync();
    const month = new Date(v.clock.now()).toISOString().slice(0, 7);
    expect(paths("ferry")).toEqual([]);
    expect(paths("train")).toEqual(["guide.md"]);
    expect(paths(`ferry as-of:${month}`)).toEqual(["guide.md"]);
    expect(paths("ferry as-of:2001-01")).toEqual([]);
    await s.save();
    const again = new Searcher(v.z, store);
    await again.open();
    expect(again.search("train", null).hits).toHaveLength(1);
    const o = v.z.itemAt("Trip")?.obj;
    if (o) await unfreeze(v.z, o, "RESOURCE");
    await again.sync();
    expect(again.search("lighthouse", null).hits.map((h) => h.item.path)).toEqual(["Trip/plan.md"]);
    if (o) await freeze(v.z, o.id);
  });
  it("ゴミ箱のものは in:trash のときだけ出る", async () => {
    const v = await vault(new Clock(), new Rng(4));
    v.host.put("a.md", "zebra");
    v.host.put("Zebra.md", "none");
    v.z.scan();
    const s = new Searcher(v.z, blobs());
    await s.open();
    const it = v.z.itemAt("a.md");
    if (it) await run(v.z, plan(v.z, it, { to: "trash" }));
    await s.sync();
    expect(s.search("zebra", null).hits.map((h) => h.item.path)).toEqual(["Zebra.md"]);
    expect(s.search("zebra in:trash", null).hits.map((h) => h.item.path)).toEqual(["Zebra.md", "a.md"]);
  });
});
