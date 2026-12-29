// ノート以外のファイル（PDF・画像など）の分類。中身を1バイトも変えないことを、どの操作でも確かめる
import { describe, expect, it } from "vitest";
import { fileOf, fileTitle } from "../src/core/files";
import { DAY, type Zone } from "../src/core/types";
import { forkArchive, purge, runPurges } from "../src/service/archive";
import { create, plan, rename, restore, run, type Mode, type Outcome, type Target } from "../src/service/moves";
import { reconcile } from "../src/service/reconcile";
import { importAll, proposal } from "../src/service/setup";
import type { Item } from "../src/service/zones";
import { Clock, Rng } from "./helpers";
import { syncFiles, vault, type Vault } from "./memhost";

const PDF = "%PDF-1.7\n---\ntitle: not yaml\n---\nbinary \u0000\u0001 data";
const make = (seed = 1): Promise<Vault> => vault(new Clock(), new Rng(seed));
const item = (v: Vault, p: string): Item => {
  v.z.scan();
  const i = v.z.itemAt(p);
  if (!i) throw new Error(p);
  return i;
};
const to = (v: Vault, p: string, target: Target, mode: Mode = "move"): Promise<Outcome> =>
  run(v.z, plan(v.z, item(v, p), target, mode), { gate: { lease_until: v.clock.now() + 5 * DAY, exit_criteria: "done" }, outcome: "DONE" });
async function zone(v: Vault, p: string, z: Zone): Promise<Outcome> {
  const r = await to(v, p, { to: "zone", zone: z });
  expect(r).toMatchObject({ ok: true });
  return r;
}
async function settle(v: Vault, wait = 10_000): Promise<void> {
  v.clock.t += wait;
  await reconcile(v.z);
  await reconcile(v.z);
}
const state = (v: Vault, p: string): string | null => {
  v.z.scan();
  return v.z.objAt(p)?.state ?? null;
};

describe("ノート以外のファイルの分類", () => {
  it("5つのゾーンを移せて、取り消せて、中身は変わらない", async () => {
    const v = await make();
    v.host.put("Manual.pdf", PDF);
    for (const [z, s] of [["areas", "AREA"], ["resources", "RESOURCE"], ["projects", "PROJECT"], ["archives", "ARCHIVE"], ["unsorted", "INBOX"]] as [Zone, string][]) {
      const before = state(v, "Manual.pdf");
      const r = await zone(v, "Manual.pdf", z);
      await settle(v);
      expect(state(v, "Manual.pdf")).toBe(s);
      if (r.ok && z !== "areas") {
        expect(await r.undo?.()).toBe(true);
        expect(state(v, "Manual.pdf")).toBe(before);
        await zone(v, "Manual.pdf", z);
      }
      expect(v.host.text("Manual.pdf")).toBe(PDF);
      expect(item(v, "Manual.pdf")).toMatchObject({ name: "Manual.pdf", md: false, folder: false, root: true });
    }
    expect([...v.host.files.keys()]).toEqual(["Manual.pdf"]);
  });
  it("分類しない限り登録しない。タグは付けられない", async () => {
    const v = await make();
    v.host.put("a.png", "x");
    v.host.put("Box/b.png", "x");
    v.host.put("Box/n.md", "n");
    await zone(v, "Box", "areas");
    await settle(v);
    expect([state(v, "a.png"), state(v, "Box/b.png")]).toEqual([null, null]);
    await zone(v, "a.png", "resources");
    expect(plan(v.z, item(v, "a.png"), { to: "tag", tag: "x", from: null })).toMatchObject({ ok: false, reason: { code: "NOT_AN_OBJECT" } });
  });
  it("名前と場所の変更に付いていき、記録も直す", async () => {
    const v = await make();
    v.host.put("a.pdf", PDF);
    v.host.put("Box/n.md", "n");
    await zone(v, "Box", "areas");
    await zone(v, "a.pdf", "resources");
    const id = v.z.objAt("a.pdf")?.id;
    expect(await rename(v.z, item(v, "a.pdf"), "b")).toMatchObject({ ok: true });
    expect(v.z.model.get(id)).toMatchObject({ file: "b.pdf", title: "b.pdf", state: "RESOURCE" });
    // Obsidian のファイル一覧での変更
    await v.host.rename("b.pdf", "c.pdf");
    v.z.renamed("b.pdf", "c.pdf");
    await settle(v);
    expect(v.z.model.get(id)?.file).toBe("c.pdf");
    // Obsidian の外での変更。知らせは届かない
    v.clock.t += 1000;
    await v.host.rename("c.pdf", "d.pdf");
    await settle(v);
    expect(v.z.model.get(id)?.file).toBe("d.pdf");
    expect(await to(v, "d.pdf", { to: "folder", path: "Box" })).toMatchObject({ ok: true });
    await settle(v);
    expect(v.z.model.get(id)).toMatchObject({ file: "Box/d.pdf", state: "MEMBER", effective: "AREA" });
    await zone(v, "Box/d.pdf", "projects");
    expect(v.z.model.get(id)).toMatchObject({ file: "d.pdf", state: "PROJECT" });
    await zone(v, "d.pdf", "resources");
    // 入れてある最上位フォルダごと名前が変わる
    expect(await to(v, "d.pdf", { to: "folder", path: "Box" })).toMatchObject({ ok: true });
    await rename(v.z, item(v, "Box"), "Crate");
    await settle(v, 2 * DAY);
    expect(v.z.model.get(id)).toMatchObject({ file: "Crate/d.pdf", state: "MEMBER" });
    expect(v.z.conflicts()).toEqual([]);
    expect(v.host.text("Crate/d.pdf")).toBe(PDF);
  });
  it("見分けの付かないファイルが2つあれば、取り違えずに見つからないとする", async () => {
    const v = await make();
    v.host.put("a.pdf", PDF);
    await zone(v, "a.pdf", "resources");
    await settle(v);
    const f = v.host.files.get("a.pdf");
    if (!f) throw new Error();
    v.host.files.delete("a.pdf");
    v.host.files.set("x.pdf", f);
    v.host.files.set("y.pdf", { ...f });
    await settle(v);
    expect([state(v, "x.pdf"), state(v, "y.pdf")]).toEqual([null, null]);
    await settle(v, 2 * DAY);
    expect(v.z.conflicts().map((c) => c.kind)).toEqual(["missing"]);
  });
  it("凍結中に書き換えられたら、変更を別に残して元に戻す。名前が変わっても追う", async () => {
    const v = await make();
    v.host.put("a.pdf", PDF);
    await zone(v, "a.pdf", "archives");
    v.clock.t += 1000;
    v.host.put("a.pdf", "changed!");
    await settle(v);
    expect(v.host.text("a.pdf")).toBe(PDF);
    expect(v.host.text("a (changed).pdf")).toBe("changed!");
    expect(state(v, "a (changed).pdf")).toBe("INBOX");
    await v.host.rename("a.pdf", "b.pdf");
    v.z.renamed("a.pdf", "b.pdf");
    await settle(v, 2 * DAY);
    expect(state(v, "b.pdf")).toBe("ARCHIVE");
    await zone(v, "b.pdf", "resources");
    await settle(v);
    expect(v.z.objAt("b.pdf")).toMatchObject({ file: "b.pdf", state: "RESOURCE" });
    expect(v.host.text("b.pdf")).toBe(PDF);
  });
  it("凍結したものから新しい Project を始められる", async () => {
    const v = await make();
    v.host.put("a.pdf", PDF);
    await zone(v, "a.pdf", "archives");
    const r = await forkArchive(v.z, item(v, "a.pdf").obj as never, { lease_until: v.clock.now() + DAY, exit_criteria: "done" });
    expect(r).toEqual({ ok: true, path: "a-2.pdf" });
    expect([state(v, "a.pdf"), state(v, "a-2.pdf"), v.host.text("a-2.pdf")]).toEqual(["ARCHIVE", "PROJECT", PDF]);
  });
  it("フォルダごと凍結しても、分類済みのファイルの中身は変わらない", async () => {
    const v = await make();
    v.host.put("a.pdf", PDF);
    v.host.put("Box/n.md", "see [[a.pdf]]");
    await zone(v, "Box", "areas");
    await zone(v, "a.pdf", "resources");
    await to(v, "a.pdf", { to: "folder", path: "Box" });
    await zone(v, "Box", "archives");
    await settle(v);
    expect(v.z.objAt("Box/a.pdf")).toMatchObject({ effective: "ARCHIVE" });
    v.clock.t += 1000;
    v.host.put("Box/a.pdf", "oops");
    await settle(v);
    expect(v.host.text("Box/a.pdf")).toBe(PDF);
  });
  it("ゴミ箱に入れ、戻し、完全に削除できる", async () => {
    const v = await make();
    v.host.put("a.pdf", PDF);
    v.host.put("b.pdf", "other");
    await zone(v, "a.pdf", "areas");
    expect(await to(v, "a.pdf", { to: "trash" })).toMatchObject({ ok: true });
    await settle(v);
    expect(v.z.objAt("a.pdf")?.discarded_at).not.toBeNull();
    expect(v.host.files.has("a.pdf")).toBe(true);
    await restore(v.z, item(v, "a.pdf").obj as never);
    expect(v.z.objAt("a.pdf")?.discarded_at).toBeNull();
    await to(v, "a.pdf", { to: "trash" });
    expect(await purge(v.z, item(v, "a.pdf").obj as never, false)).toMatchObject({ ok: true });
    await settle(v);
    await runPurges(v.z);
    expect([...v.host.files.keys()]).toEqual(["b.pdf"]);
    expect(v.host.trashed.has("a.pdf")).toBe(true);
    // 同じ名前で作り直したものは、別のもの
    v.host.put("a.pdf", PDF);
    await settle(v, 2 * DAY);
    expect([state(v, "a.pdf"), v.z.conflicts().length]).toEqual([null, 0]);
    await zone(v, "a.pdf", "resources");
    expect(state(v, "a.pdf")).toBe("RESOURCE");
  });
  it("コピー・参照・取り込みに使える", async () => {
    const v = await make();
    v.host.put("a.pdf", PDF);
    await zone(v, "a.pdf", "resources");
    expect(await to(v, "a.pdf", { to: "zone", zone: "areas" }, "copy")).toMatchObject({ ok: true });
    expect([state(v, "a-2.pdf"), v.host.text("a-2.pdf")]).toEqual(["AREA", PDF]);
    const p = await create(v.z, { title: "Plan", zone: "projects", attrs: { lease_until: v.clock.now() + DAY, exit_criteria: "ok" } });
    if (!p.ok) throw new Error();
    expect(await to(v, "a.pdf", { to: "note", id: p.id }, "copy")).toMatchObject({ ok: true });
    expect(v.z.model.targets(p.id, "DEPENDS_ON").map((o) => o.title)).toEqual(["a.pdf"]);
    expect(v.host.text(p.path)).toContain("a.pdf");
    v.z.settings.transparent = ["Resources"];
    v.host.put("Resources/scan.png", "x");
    v.host.put("loose.png", "x");
    const rows = proposal(v.z);
    expect(rows.map((r) => [r.path, r.zone])).toEqual([["Resources/scan.png", "resources"]]);
    expect((await importAll(v.z, rows)).failed).toEqual([]);
    expect(state(v, "Resources/scan.png")).toBe("RESOURCE");
  });
  it("2台で分類と改名が伝わり、互いに戻し合わない", async () => {
    const clock = new Clock();
    const [a, b] = [await vault(clock, new Rng(1)), await vault(clock, new Rng(2))];
    a.host.put("a.pdf", PDF);
    await zone(a, "a.pdf", "resources");
    const round = async (): Promise<void> => {
      syncFiles(a, b);
      for (const v of [a, b]) {
        await v.z.engine.poll();
        await settle(v);
      }
    };
    await round();
    expect(state(b, "a.pdf")).toBe("RESOURCE");
    await rename(a.z, item(a, "a.pdf"), "b");
    // 操作だけが先に届く
    a.io.syncTo(b.io);
    await b.z.engine.poll();
    await settle(b);
    expect(b.z.objAt("a.pdf")).toMatchObject({ file: "b.pdf", state: "RESOURCE" });
    for (let i = 0; i < 3; i++) await round();
    const n = [a.z.engine.ops.length, b.z.engine.ops.length];
    for (let i = 0; i < 3; i++) await round();
    expect([a.z.engine.ops.length, b.z.engine.ops.length]).toEqual(n);
    for (const v of [a, b]) {
      expect(v.z.objAt("b.pdf")).toMatchObject({ file: "b.pdf", state: "RESOURCE" });
      expect(v.host.files.has("a.pdf")).toBe(false);
      expect(v.z.conflicts()).toEqual([]);
    }
  });
  it("操作の中の場所は、安全なものだけを使う", () => {
    expect(fileOf(fileTitle("Box/a.pdf"))).toBe("Box/a.pdf");
    for (const p of ["../a.pdf", ".obsidian/x.json", "_folder-zones/x.png", "/a.pdf", "a.md"]) expect(fileOf(fileTitle(p))).toBeNull();
    expect(fileOf("a.pdf")).toBeNull();
  });
});
