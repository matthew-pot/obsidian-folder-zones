import { describe, expect, it } from "vitest";
import { K } from "../src/core/projection";
import { DAY, type Obj } from "../src/core/types";
import { dehydrate, forkForProject } from "../src/service/archive";
import { exportAll, resume, stripKeys } from "../src/service/export";
import { plan, run } from "../src/service/moves";
import { reconcile } from "../src/service/reconcile";
import { applyMerge, orphans, planMerge, refactor, sections, staleOf } from "../src/service/review";
import { importAll, parentCandidates, proposal, zoneFromName, flatten } from "../src/service/setup";
import { Clock, Rng } from "./helpers";
import { vault, type Vault } from "./memhost";
import { EditMeter } from "../src/service/activity";

const obj = (v: Vault, p: string): Obj => {
  v.z.scan();
  const o = v.z.itemAt(p)?.obj;
  if (!o) throw new Error(p);
  return o;
};
async function zone(v: Vault, p: string, zone: "projects" | "areas" | "resources" | "archives"): Promise<void> {
  v.z.scan();
  const it = v.z.itemAt(p);
  if (!it) throw new Error(p);
  const r = await run(v.z, plan(v.z, it, { to: "zone", zone }), { gate: { lease_until: v.clock.now() + 9 * DAY, exit_criteria: "x" }, outcome: "DONE" });
  if (!r.ok) throw new Error(r.reason.code);
}
describe("取り込み（§10.1）", () => {
  it("親フォルダの名前からゾーンを推し量る", () => {
    expect(["1_Projects", "2 Areas", "Resource", "04-archive", "資料", "Projector", "My Areas"].map(zoneFromName)).toEqual(["projects", "areas", "resources", "archives", "resources", null, null]);
  });
  it("設定の前は何も書かず、取り込みでファイルは動かず、リンクの数も変わらない", async () => {
    const v = await vault(new Clock(), new Rng(1), { setupDone: false });
    for (const [p, t] of Object.entries({ "1_Projects/Fence/plan.md": "[[paint]] [[nothing]]", "2_Areas/House/a.md": "a", "3_Resources/paint.md": "p", "4_Archives/Old/o.md": "[[paint]]", "Mix/x.md": "x", "loose.md": "l" })) v.host.put(p, t);
    const before = new Map([...v.host.files].map(([p, f]) => [p, f.mtime]));
    v.clock.t += DAY;
    await reconcile(v.z);
    expect([...v.host.files].every(([p, f]) => before.get(p) === f.mtime)).toBe(true);
    expect(v.io.files.size).toBe(0);
    expect(parentCandidates(v.z)).toEqual(["1_Projects", "2_Areas", "3_Resources", "4_Archives"]);
    v.z.settings.transparent = parentCandidates(v.z);
    const rows = proposal(v.z);
    expect(rows.map((r) => [r.path, r.zone])).toEqual([["1_Projects/Fence", "projects"], ["2_Areas/House", "areas"], ["3_Resources/paint.md", "resources"], ["4_Archives/Old", "archives"], ["Mix", "unsorted"], ["loose.md", "unsorted"]]);
    const r = await importAll(v.z, rows.slice(0, 3));
    expect(r.failed).toEqual([]);
    const rest = await importAll(v.z, proposal(v.z));
    expect([rest.failed, rest.before]).toEqual([[], rest.after]);
    expect([r.before, r.after]).toEqual([{ resolved: 2, broken: 1 }, { resolved: 2, broken: 1 }]);
    expect(r.unset).toEqual([obj(v, "1_Projects/Fence").id]);
    expect([obj(v, "4_Archives/Old").state, obj(v, "2_Areas/House").state, obj(v, "1_Projects/Fence").state]).toEqual(["ARCHIVE", "AREA", "INBOX"]);
    expect([...before.keys()].every((p) => v.host.files.has(p))).toBe(true);
    expect(v.host.files.has("Mix/Mix.md")).toBe(false);
    const f = await flatten(v.z, "2_Areas");
    expect([f.moved, f.before]).toEqual([1, f.after]);
    expect(obj(v, "House").state).toBe("AREA");
  });
});
describe("書き出しとキーの削除（§10.2）", () => {
  it("階層を作り、スタブの本文を戻し、リンクを先で解決できる形にする", async () => {
    const v = await vault(new Clock(), new Rng(2), { dehydrate: true });
    v.host.put("Fence/plan.md", "---\ntags: [diy]\n---\nsee [[paint|colours]] ![[pic.png]]");
    v.host.put("Fence/pic.png", "png");
    v.host.put("paint.md", "white");
    await zone(v, "paint.md", "resources");
    await zone(v, "Fence", "areas");
    await zone(v, "Fence", "archives");
    expect((await dehydrate(v.z, obj(v, "Fence"), true)).ok).toBe(true);
    const r = await exportAll(v.z, true);
    expect(r.missing).toEqual([]);
    const text = v.host.text(`${r.folder}/4_Archives/Fence/plan.md`);
    expect(text).toContain("[[3_Resources/paint|colours]] ![[4_Archives/Fence/pic.png]]");
    expect(text).not.toContain("folderzones_");
    expect(text).toContain("diy");
    const prov = JSON.parse(v.host.text(`${r.folder}/provenance.json`)) as { used: object };
    expect(Object.keys(prov.used)).toHaveLength(1);
    v.z.scan();
    expect(v.z.itemAt(r.folder)).toBeNull();
    const s = await stripKeys(v.z);
    expect(s.ok).toBe(true);
    expect(v.host.text("Fence/plan.md")).toContain("see [[paint|colours]]");
    expect([...v.host.files.keys()].some((p) => !p.startsWith("_") && v.host.text(p).includes("folderzones_"))).toBe(false);
    v.clock.t += 2 * DAY;
    await reconcile(v.z);
    expect(v.z.conflicts()).toEqual([]);
  });
  it("キーを消した後に再開すると、同じ項目が元のゾーンに戻る", async () => {
    const v = await vault(new Clock(), new Rng(4));
    v.host.put("P/a.md", "text");
    v.host.put("b.md", "text");
    await zone(v, "P", "areas");
    await zone(v, "b.md", "resources");
    const ids = [obj(v, "P").id, obj(v, "b.md").id, obj(v, "P/a.md").id];
    const count = v.z.model.live().length;
    await stripKeys(v.z);
    await resume(v.z);
    v.clock.t += 2 * DAY;
    await reconcile(v.z);
    expect([obj(v, "P").id, obj(v, "b.md").id, obj(v, "P/a.md").id]).toEqual(ids);
    expect(v.z.itemAt("P")?.state).toBe("AREA");
    expect(v.z.model.live().length).toBe(count);
    expect(v.z.conflicts()).toEqual([]);
  });
});
describe("整理（§8.3）とフォーク（§7.2）", () => {
  it("編集量から停滞を見分ける", async () => {
    const v = await vault(new Clock(), new Rng(3));
    v.host.put("P/a.md", "");
    await zone(v, "P", "projects");
    const m = new EditMeter(v.z);
    await m.opened("P/a.md");
    const rng = new Rng(9);
    v.host.put("P/a.md", v.host.text("P/a.md") + Array.from({ length: 700 }, () => String.fromCharCode(0x4e00 + rng.int(3000))).join(""));
    await m.modified("P/a.md");
    await m.flush(true);
    v.clock.t += 8 * DAY;
    expect(staleOf(v.z, obj(v, "P"))).toBeNull();
    v.clock.t += 0.5 * DAY;
    expect(obj(v, "P").energy).toBeGreaterThan(500);
    v.clock.t += DAY;
    expect(staleOf(v.z, obj(v, "P"))).toBe("OVERDUE");
  });
  it("節を分け、作業記録らしさを示し、解体すると Resource と凍結になる", async () => {
    const s = sections("intro\n# Log\n- 2026-01-02 did x\n- [x] done\n```\n# not a heading\n```\n# Idea\nWhy it works\n");
    expect(s.map((x) => [x.title, x.log])).toEqual([["", false], ["Log", true], ["Idea", false]]);
    expect(sections("# Log\n- 2026-01-02 did x\n- [x] done\n")[0]?.log).toBe(true);
    const v = await vault(new Clock(), new Rng(4));
    v.host.put("p.md", "# Idea\nWhy it works\n");
    await zone(v, "p.md", "projects");
    expect((await refactor(v.z, obj(v, "p.md"), "What I learned", ["# Idea\nWhy it works"], "DROPPED")).ok).toBe(true);
    expect([obj(v, "p.md").state, obj(v, "What I learned.md").state]).toEqual(["ARCHIVE", "RESOURCE"]);
  });
  it("フォークを戻すと基点が進み、次に同じ変更で衝突しない", async () => {
    const v = await vault(new Clock(), new Rng(5));
    v.host.put("P/n.md", "n");
    v.host.put("lib.md", "one\ntwo\nthree\nfour\nfive\n");
    await zone(v, "P", "projects");
    await zone(v, "lib.md", "resources");
    const f = await forkForProject(v.z, obj(v, "lib.md"), obj(v, "P"));
    if (!f.ok) throw new Error(f.reason.code);
    expect(obj(v, f.path).container).toBe(obj(v, "P").id);
    v.host.put(f.path, v.host.text(f.path).replace("two", "TWO"));
    v.host.put("lib.md", v.host.text("lib.md").replace("five", "FIVE"));
    for (let i = 0; i < 2; i++) {
      const p = await planMerge(v.z, obj(v, f.path));
      if ("error" in p) throw new Error(p.error);
      expect(p.conflicts).toBe(0);
      expect(await applyMerge(v.z, obj(v, f.path), p, p.after)).toEqual({ ok: true });
    }
    expect(v.host.text("lib.md").split("---\n").pop()).toBe("one\nTWO\nthree\nfour\nFIVE\n");
  });
  it("30日より前の、リンクの無い未分類だけを孤立とする", async () => {
    const v = await vault(new Clock(), new Rng(6));
    v.host.put("a.md", "alone");
    v.host.put("b.md", "[[c]]");
    v.host.put("c.md", "c");
    v.clock.t += 10_000;
    await reconcile(v.z);
    expect(orphans(v.z)).toEqual([]);
    v.clock.t += 31 * DAY;
    expect(orphans(v.z).map((i) => i.path)).toEqual(["a.md"]);
    expect(v.host.fm("a.md")?.[K.state]).toBe("INBOX");
  });
});
