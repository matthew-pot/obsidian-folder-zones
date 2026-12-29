// 目標値（仕様の性能の表）に対する実測。npm run perf で走らせる
import { describe, it } from "vitest";
import { Clock, Rng } from "../tests/helpers";
import { vault } from "../tests/memhost";
import { importAll, proposal } from "../src/service/setup";
import { freeze } from "../src/service/archive";
import { plan, run } from "../src/service/moves";
import { reconcile } from "../src/service/reconcile";
import { contents, rootsByZone } from "../src/ui/places";
import { Searcher } from "../src/search/searcher";

const N = Number(process.env.NOTES ?? 20000);
const p95 = (l: number[]): string => `${(l.sort((a, b) => a - b)[Math.floor(l.length * 0.95)] ?? 0).toFixed(1)} ms`;
const time = (n: number, fn: () => unknown): string => p95(Array.from({ length: n }, () => {
  const t = performance.now();
  fn();
  return performance.now() - t;
}));
describe("速さ", () => {
  it(`${N} ノート`, async () => {
    const out: Record<string, string> = {};
    const once = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
      const t = performance.now();
      await fn();
      out[name] = `${(performance.now() - t).toFixed(0)} ms`;
    };
    const v = await vault(new Clock(), new Rng(1));
    const words = "garden soil water fence paint bread rye bike trail book paper light stone river".split(" ");
    const rng = new Rng(2);
    const folders = Math.floor(N / 40);
    for (let i = 0; i < N; i++) {
      const loose = i < 2000;
      v.host.put(loose ? `Loose ${i}.md` : `Topic ${i % folders}/Part ${i % 5}/Note ${i}.md`, `${Array.from({ length: 80 }, () => rng.pick(words)).join(" ")} [[Note ${(i * 7) % N}]]`);
    }
    const { z } = v;
    // 前付けは Obsidian が索引済みの値を返す。代役が毎回読み直す時間を混ぜない
    const known = new WeakMap<Uint8Array, ReturnType<typeof v.host.fm>>();
    const read = v.host.fm.bind(v.host);
    v.host.fm = (p) => {
      const d = v.host.files.get(p)?.data;
      if (!d) return null;
      if (!known.has(d)) known.set(d, read(p));
      return known.get(d) ?? null;
    };
    // リンクの解決は Obsidian の索引の仕事なので、測る対象から外す
    v.host.links = () => [];
    await once("走査", async () => z.scan());
    const rows = proposal(z);
    rows.forEach((r, i) => (r.zone = i % 3 === 0 ? "areas" : "resources"));
    await once(`取り込み（${rows.length} 件）`, () => importAll(z, rows));
    await once("照合 1 回目", () => reconcile(z));
    await once("照合 2 回目", () => reconcile(z));
    out["走査 p95"] = time(20, () => z.scan());
    out["ゾーンごとの集計 p95"] = time(20, () => rootsByZone(z));
    out["Resources の中身 p95"] = time(20, () => contents(z, { kind: "zone", zone: "resources" }));
    const it0 = z.itemAt("Topic 1");
    if (it0) out["落とし先 200 個の判定 p95"] = time(10, () => {
      for (let i = 0; i < 200; i++) plan(z, it0, { to: "folder", path: `Topic ${i + 2}` });
    });
    // 配下50件、参照先50件の凍結
    for (let i = 0; i < 50; i++) v.host.put(`Big/Page ${i}.md`, `${"dry stone wall ".repeat(200)}${i}`);
    z.scan();
    const big = z.itemAt("Big");
    if (big) await run(z, plan(z, big, { to: "zone", zone: "resources" }));
    z.scan();
    v.host.links = (p) => (p.startsWith("Big/Page ") ? [{ path: `Loose ${p.slice(9, -3)}.md`, embed: false }] : []) as ReturnType<typeof v.host.links>;
    await once("凍結（配下50・参照先50）", async () => {
      const r = await freeze(z, z.itemAt("Big")?.obj?.id ?? "");
      if (!r.ok) throw new Error(r.reason.code);
    });
    const s = new Searcher(z, { get: async () => null, set: async () => undefined }, () => new Promise((r) => setTimeout(r)));
    await s.open();
    await once("索引を作る", () => s.sync());
    out["検索 p95"] = time(20, () => s.search("garden fence", null));
    console.log(JSON.stringify(out, null, 1));
  }, 300_000);
});
