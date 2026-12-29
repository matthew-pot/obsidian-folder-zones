// 一度見つかった不具合が戻らないことを確かめる
import { describe, expect, it } from "vitest";
import { endOfDay, K } from "../src/core/projection";
import { decodeSegment } from "../src/core/oplog";
import { DAY, type Zone } from "../src/core/types";
import { dehydrate, purge } from "../src/service/archive";
import { exportAll, resume, stripKeys } from "../src/service/export";
import { discardAnyway, link, plan, rename, run, setAttrs, setTags, unsortAnyway, type Mode, type Outcome, type Target } from "../src/service/moves";
import { act, reconcile } from "../src/service/reconcile";
import { DEFAULTS, followOrders, followPaths, moved, readSettings, type Settings } from "../src/service/settings";
import type { Item } from "../src/service/zones";
import { Searcher } from "../src/search/searcher";
import { canOpen, contents, movedLoc, row, under, viewOf } from "../src/ui/places";
import { Clock, Rng } from "./helpers";
import { syncFiles, vault, type Vault } from "./memhost";

const HOUR = 3_600_000;
const make = (s: Partial<Settings> = {}): Promise<Vault> => vault(new Clock(), new Rng(1), s);
const item = (v: Vault, p: string): Item => {
  v.z.scan();
  const i = v.z.itemAt(p);
  if (!i) throw new Error(p);
  return i;
};
const to = (v: Vault, p: string, target: Target, mode: Mode = "move"): Promise<Outcome> =>
  run(v.z, plan(v.z, item(v, p), target, mode), { gate: { lease_until: v.clock.now() + 5 * DAY, exit_criteria: "done" }, outcome: "DONE" });
async function zone(v: Vault, p: string, z: Zone): Promise<void> {
  expect(await to(v, p, { to: "zone", zone: z })).toMatchObject({ ok: true });
}
async function settle(v: Vault, wait = 10_000): Promise<void> {
  v.clock.t += wait;
  await reconcile(v.z);
  await reconcile(v.z);
}
const state = (v: Vault, p: string): string | null => {
  const o = v.z.objAt(p);
  return o ? o.state + (o.discarded_at === null ? "" : "/DISCARDED") : null;
};
const notes = (v: Vault): string[] => [...v.host.files.keys()].filter((p) => p.endsWith(".md")).sort();

describe("ファイルと記録の照らし合わせ", () => {
  it("まだ届いていないノートを、消えたものとして捨てない", async () => {
    const clock = new Clock();
    const [a, b] = [await vault(clock, new Rng(1)), await vault(clock, new Rng(2))];
    a.host.put("Box/one.md", "one");
    a.host.put("loose.md", "x");
    await zone(a, "Box", "areas");
    await settle(a);
    a.io.syncTo(b.io);
    await b.z.engine.poll();
    await reconcile(b.z);
    await settle(b, DAY + HOUR);
    b.io.syncTo(a.io);
    await a.z.engine.poll();
    await settle(a);
    expect([state(a, "Box/one.md"), state(a, "loose.md")]).toEqual(["MEMBER", "INBOX"]);
  });
  it("この端末にあったノートが消えたら、静かに片付ける", async () => {
    const v = await make();
    v.host.put("loose.md", "x");
    await settle(v);
    const id = v.z.objAt("loose.md")?.id ?? "";
    await v.host.trash("loose.md");
    await settle(v);
    await settle(v, DAY + HOUR);
    expect(v.z.model.get(id)?.discarded_at).not.toBeNull();
  });
  it("後から管理外にしただけのノートを捨てない", async () => {
    const v = await make();
    v.host.put("Box/one.md", "one");
    await zone(v, "Box", "areas");
    await settle(v);
    v.z.settings.unmanaged = ["Box"];
    await settle(v);
    await settle(v, DAY + HOUR);
    v.z.settings.unmanaged = [];
    await settle(v);
    expect(state(v, "Box/one.md")).toBe("MEMBER");
  });
  it("識別子を書いている途中で走査しても、書き漏らさない", async () => {
    const v = await make();
    for (let i = 0; i < 5; i++) v.host.put(`Box/${i}.md`, `text ${i}`);
    const edit = v.host.editFm.bind(v.host);
    let n = 0;
    v.host.editFm = async (p, f) => {
      await edit(p, f);
      if (++n === 2) v.z.scan();
    };
    await zone(v, "Box", "areas");
    await settle(v);
    expect(notes(v).filter((p) => !v.host.text(p).includes("folderzones_id"))).toEqual([]);
  });
  it("ほかのアプリで作った写しが、元のノートの分類を奪わない", async () => {
    const v = await make();
    v.host.put("Untitled.md", "x");
    await settle(v);
    await v.z.move("Untitled.md", "Plan.md");
    await zone(v, "Plan.md", "projects");
    await settle(v);
    v.host.put("Plan 1.md", `${v.host.text("Plan.md")} changed`);
    await settle(v);
    await settle(v, 11 * 60_000);
    expect([state(v, "Plan.md"), state(v, "Plan 1.md")]).toEqual(["PROJECT", "INBOX"]);
  });
  it("透過フォルダの名前が外で変わっても、中の分類を消さない", async () => {
    const v = await make({ transparent: ["Work"] });
    v.host.put("Work/Foo/a.md", "a");
    v.host.put("Work/Bar/b.md", "b");
    await zone(v, "Work/Foo", "projects");
    await zone(v, "Work/Bar", "areas");
    await settle(v);
    await v.host.rename("Work", "Work2");
    await settle(v);
    await settle(v, DAY + HOUR);
    expect([state(v, "Work2/Foo/Foo.md"), state(v, "Work2/Foo/a.md"), state(v, "Work2/Bar/Bar.md"), state(v, "Work2/Bar/b.md")]).toEqual(["PROJECT", "MEMBER", "AREA", "MEMBER"]);
  });
  it("凍結したものの名前を変えても、改変とみなさない", async () => {
    const v = await make();
    v.host.put("A.md", "body");
    await zone(v, "A.md", "archives");
    await v.host.rename("A.md", "B.md");
    await settle(v);
    expect(notes(v)).toEqual(["B.md"]);
  });
  it("凍結したノートを2回変えたら、両方の内容を別々に残す", async () => {
    const v = await make();
    v.host.put("A.md", "body");
    await zone(v, "A.md", "archives");
    await settle(v);
    for (const k of ["first", "second"]) {
      await v.host.editFm("A.md", (fm) => void (fm[k] = `memo-${k}`));
      await settle(v);
    }
    const all = notes(v).map((p) => v.host.text(p)).join();
    expect(all).toContain("memo-first");
    expect(all).toContain("memo-second");
  });
  it("時間帯の違う2台が、期限を書き直し合わない", async () => {
    const zone0 = process.env.TZ;
    const at = async (tz: string, v: Vault): Promise<void> => {
      process.env.TZ = tz;
      v.clock.t += 120_000;
      await v.z.engine.poll();
      await reconcile(v.z);
    };
    try {
      process.env.TZ = "Asia/Tokyo";
      const clock = new Clock();
      const [a, b] = [await vault(clock, new Rng(1)), await vault(clock, new Rng(2))];
      a.host.put("P.md", "p");
      await zone(a, "P.md", "projects");
      let writes = 0;
      for (const v of [a, b]) {
        const edit = v.host.editFm.bind(v.host);
        v.host.editFm = async (p, f) => {
          writes++;
          await edit(p, f);
        };
      }
      for (let i = 0; i < 4; i++) {
        syncFiles(a, b);
        await at("Asia/Tokyo", a);
        syncFiles(a, b);
        await at("Europe/London", b);
      }
      expect(writes).toBe(0);
    } finally {
      if (zone0 === undefined) delete process.env.TZ;
      else process.env.TZ = zone0;
    }
  });
  it("別の場所へ動いた凍結フォルダは、名前に点があっても元に戻せる", async () => {
    const v = await make();
    v.host.put("v1.2 plan/a.md", "a");
    v.host.put("Box/b.md", "b");
    await zone(v, "v1.2 plan", "archives");
    await zone(v, "Box", "areas");
    await v.host.rename("v1.2 plan", "Box/v1.2 plan");
    await settle(v);
    const c = v.z.conflicts();
    expect(c.map((x) => x.kind)).toEqual(["place"]);
    if (c[0]) await act(v.z, c[0], "restore-place");
    expect(notes(v)).toContain("v1.2 plan/a.md");
  });
  it("ほかの画面でフォルダの名前を変えたら、タイトルも合わせる", async () => {
    const v = await make();
    v.host.put("Old/a.md", "a");
    await zone(v, "Old", "areas");
    await v.host.rename("Old", "New");
    v.z.scan();
    await v.z.followTitle("Old", "New");
    expect(item(v, "New").name).toBe("New");
  });
});

describe("操作", () => {
  it("読めないプロパティの付いたノートを、壊さずに写し、登録はしない", async () => {
    const v = await make();
    const src = "---\nauthor: a: b\nmemo: keep me\n---\nbody\n";
    v.host.put("n.md", src);
    v.host.put("hr.md", "---\njust a paragraph\n---\nbody\n");
    for (const p of ["n.md", "hr.md"]) await to(v, p, { to: "zone", zone: "resources" }, "copy");
    expect([v.host.text("n-2.md"), v.host.text("hr-2.md")]).toEqual([src, "---\njust a paragraph\n---\nbody\n"]);
    const x = await exportAll(v.z);
    expect(v.host.text(`${x.folder}/${[...v.host.files.keys()].find((p) => p.startsWith(x.folder) && p.endsWith("/n.md"))?.slice(x.folder.length + 1) ?? ""}`)).toBe(src);
    expect(await to(v, "n.md", { to: "zone", zone: "archives" })).toEqual({ ok: false, reason: { code: "BAD_YAML" } });
    expect(v.host.text("n.md")).toBe(src);
  });
  it("数で書いた別名とタグを失わない", async () => {
    const v = await make();
    v.host.put("Orwell.md", "---\naliases: [1984, Big]\ntags: [2024, x]\n---\n");
    await settle(v);
    const r = await setTags(v.z, item(v, "Orwell.md"), (l) => [...l, "y"]);
    await rename(v.z, item(v, "Orwell.md"), "George");
    expect(v.host.fm("Orwell.md")).toMatchObject({ aliases: ["George", 1984, "Big"], tags: ["2024", "x", "y"] });
    if (r.ok) await r.undo?.();
    expect(v.host.fm("Orwell.md")?.tags).toEqual([2024, "x"]);
  });
  it("動かしても、ファイルの名前を変えない", async () => {
    const v = await make();
    const long = `${"あ".repeat(70)}.PDF`;
    v.host.put(long, "x");
    v.host.put("C# memo.md", "x");
    v.host.put("Box/a.md", "a");
    await zone(v, "Box", "areas");
    for (const p of [long, "C# memo.md"]) await to(v, p, { to: "folder", path: "Box" });
    expect([...v.host.files.keys()]).toEqual(expect.arrayContaining([`Box/${long}`, "Box/C# memo.md"]));
  });
  it("大文字と小文字だけを変えても、番号を付けない", async () => {
    const v = await make();
    v.host.put("notes/a.md", "a");
    await zone(v, "notes", "areas");
    await rename(v.z, item(v, "notes"), "Notes");
    expect(notes(v)).toContain("Notes/a.md");
  });
  it("関係を外して捨てたり戻したりした後の取り消しで、関係も戻る", async () => {
    const v = await make();
    v.host.put("P.md", "p");
    v.host.put("R.md", "r");
    await zone(v, "P.md", "projects");
    await zone(v, "R.md", "resources");
    const id = v.z.objAt("P.md")?.id ?? "";
    await link(v.z, id, v.z.objAt("R.md")?.id ?? "", "DEPENDS_ON", true);
    const r = await discardAnyway(v.z, item(v, "R.md"));
    if (r.ok) await r.undo?.();
    expect(v.z.model.targets(id, "DEPENDS_ON")).toHaveLength(1);
    const o = v.z.objAt("R.md");
    const s = o && (await unsortAnyway(v.z, o));
    if (s?.ok) await s.undo?.();
    expect(v.z.model.targets(id, "DEPENDS_ON")).toHaveLength(1);
    expect(state(v, "R.md")).toBe("RESOURCE");
  });
  it("捨てたフォルダと同じ名前で作り直しても、分類できる", async () => {
    const v = await make();
    v.host.put("Foo/a.md", "a");
    await zone(v, "Foo", "areas");
    await settle(v);
    await to(v, "Foo", { to: "trash" });
    await v.host.trash("Foo");
    await settle(v);
    v.host.put("Foo/new.md", "new");
    await zone(v, "Foo", "areas");
    expect(state(v, "Foo/new.md")).toBe("MEMBER");
  });
  it("ゴミ箱へのコピーと、ゴミ箱の中のコピーを断る", async () => {
    const v = await make();
    v.host.put("a.md", "x");
    await zone(v, "a.md", "resources");
    expect(plan(v.z, item(v, "a.md"), { to: "trash" }, "copy").reason?.code).toBe("COPY_TO_TRASH");
    await to(v, "a.md", { to: "trash" });
    expect(plan(v.z, item(v, "a.md"), { to: "zone", zone: "resources" }, "copy").reason?.code).toBe("DISCARDED");
  });
  it("完全に削除しても、中にある管理外のフォルダは残す", async () => {
    const v = await make({ unmanaged: ["Box/private"] });
    v.host.put("Box/a.md", "a");
    v.host.put("Box/private/secret.md", "s");
    await zone(v, "Box", "areas");
    await settle(v);
    await to(v, "Box", { to: "trash" });
    const o = v.z.folderObj("Box");
    if (o) await purge(v.z, o, false);
    expect(notes(v)).toEqual(["Box/private/secret.md"]);
  });
  it("キーを2度消しても、再開すれば分類が戻る。止めている間は何も書かない", async () => {
    const v = await make();
    v.host.put("a.md", "a");
    await zone(v, "a.md", "resources");
    await stripKeys(v.z);
    v.z.scan();
    await stripKeys(v.z);
    expect(plan(v.z, item(v, "a.md"), { to: "zone", zone: "areas" }).reason?.code).toBe("PAUSED");
    expect(v.host.text("a.md")).toBe("a");
    await resume(v.z);
    v.z.scan();
    expect(state(v, "a.md")).toBe("RESOURCE");
  });
  it("中身を縮めたアーカイブがゴミ箱にあっても、キーを消せる", async () => {
    const v = await make();
    v.host.put("A.md", "body");
    await zone(v, "A.md", "archives");
    const o = v.z.objAt("A.md");
    if (o) await dehydrate(v.z, o, true);
    await to(v, "A.md", { to: "trash" });
    expect(await stripKeys(v.z)).toMatchObject({ ok: true });
    expect(v.host.text("A.md")).toBe("body");
  });
});

describe("記録と検索", () => {
  it("途中の行が壊れていたら、書きかけとは区別する", async () => {
    const v = await make();
    for (const n of ["a", "b", "c"]) v.host.put(`${n}.md`, n);
    await settle(v);
    const [p, f] = [...v.io.files].find(([x]) => x.endsWith(".jsonl")) ?? ["", { data: new Uint8Array() }];
    const text = new TextDecoder().decode(f.data);
    const l = text.split("\n");
    l[1] = (l[1] ?? "").replace("CREATE", "CREATF");
    const read = (s: string): { bad: number; torn: boolean } => decodeSegment(new TextEncoder().encode(s), p.split("/")[2] ?? "");
    expect(read(l.join("\n"))).toMatchObject({ bad: 1, torn: false });
    expect(read(text.slice(0, -20))).toMatchObject({ bad: 0, torn: true });
  });
  it("状態で絞る検索は、ほかの状態のノートが多くても取りこぼさない", async () => {
    const v = await make();
    for (let i = 0; i < 1100; i++) v.host.put(`n/${i}.md`, "budget budget budget");
    v.host.put("P.md", `budget ${"long text ".repeat(300)}`);
    await zone(v, "P.md", "projects");
    const s = new Searcher(v.z, { get: () => Promise.resolve(null), set: () => Promise.resolve() }, () => Promise.resolve());
    await s.open();
    await s.sync();
    expect(s.search("budget state:projects", null).hits.map((h) => h.item.path)).toEqual(["P.md"]);
  });
});

describe("設定と画面の中身", () => {
  it("何年も先の期限を、作成・変更・プロパティの編集で受け付ける", async () => {
    const v = await make();
    v.host.put("Fence.md", "text");
    const far = (years: number): number => endOfDay(new Date(new Date(v.clock.now()).getFullYear() + years, 5, 1));
    const due = (): number | null | undefined => v.z.objAt("Fence.md")?.lease_until;
    expect(await run(v.z, plan(v.z, item(v, "Fence.md"), { to: "zone", zone: "projects" }, "move"), { gate: { lease_until: far(3), exit_criteria: "done" } })).toMatchObject({ ok: true });
    expect(due()).toBe(far(3));
    const o = v.z.objAt("Fence.md");
    if (!o) throw new Error("no object");
    expect(await setAttrs(v.z, o, { lease_until: far(10) })).toMatchObject({ ok: true });
    expect(due()).toBe(far(10));
    await settle(v);
    await v.host.editFm("Fence.md", (fm) => void (fm[K.lease] = `${new Date(far(30)).getFullYear()}-06-01`));
    await settle(v);
    expect(due()).toBe(far(30));
  });
  it("壊れた設定は既定に戻し、正しい値と知らないキーは残す", () => {
    const s = readSettings({ orders: null, zoneOrder: {}, reminders: [null, { id: "r", obj: "o", at: 5 }], remindDays: "3", remindTime: "9", views: { a: 1, b: { mode: "list" } }, leaseDays: -5, transparent: ["Work", 3], signals: { recency: true, spread: 1 }, later: "kept" });
    expect(s).toMatchObject({ orders: {}, zoneOrder: [], reminders: [{ id: "r" }], remindDays: DEFAULTS.remindDays, remindTime: DEFAULTS.remindTime, views: { b: { mode: "list" } }, leaseDays: 1, transparent: ["Work"], signals: { recency: true, spread: false }, later: "kept" });
    expect(Object.keys(s.views)).toEqual(["b"]);
    expect(readSettings(null)).toEqual(DEFAULTS);
    expect(readSettings("x")).toEqual(DEFAULTS);
  });
  it("フォルダの名前が変わったら、設定のパスも追いかける", () => {
    const s = readSettings({ transparent: ["Work", "Other"], unmanaged: ["Work/raw"], looseFolder: "Work", templateFolder: "Workshop", stripped: { x: "Work/a.md" } });
    expect(followPaths(s, "Work", "Job")).toBe(true);
    expect(s).toMatchObject({ transparent: ["Job", "Other"], unmanaged: ["Job/raw"], looseFolder: "Job", templateFolder: "Workshop", stripped: { x: "Job/a.md" } });
    expect(followPaths(s, "Work", "Job")).toBe(false);
  });
  it("フォルダと同じ名前のタグの並びは、フォルダの名前が変わっても変えない", () => {
    const orders = { "zone:resources:tag": { ids: ["Box/x"] }, "zone:resources": { ids: ["Box/x"] } };
    followOrders(orders, "Box", "Crate");
    expect(orders).toEqual({ "zone:resources:tag": { ids: ["Box/x"] }, "zone:resources": { ids: ["Crate/x"] } });
  });
  it("登録する前にフォルダの中を並べた順は、登録した後も効く", async () => {
    const v = await make();
    for (const n of ["a", "b"]) v.host.put(`Box/${n}.md`, n);
    v.z.scan();
    const loc = { kind: "folder" as const, path: "Box" };
    const order = viewOf(v.z, loc, 2).order ?? "";
    v.z.settings.orders[order] = { ids: ["Box/b.md", "Box/a.md"] };
    await zone(v, "Box", "areas");
    v.z.scan();
    expect(contents(v.z, loc)?.[0]?.rows.map((r) => r.item?.path).filter((p) => p !== "Box/Box.md")).toEqual(["Box/b.md", "Box/a.md"]);
  });
  it("まとまりの中のフォルダの中身は、まとまりごとに別の行になる", async () => {
    const v = await make();
    v.host.put("Box/a.md", "a");
    const box = row(item(v, "Box"));
    const kids = [row(item(v, "Box/a.md"))];
    expect(under(box, kids)[0]?.key).toBe("Box/a.md");
    expect(under({ ...box, key: "group:tag:x/Box" }, kids)[0]?.key).toBe("group:tag:x/Box/Box/a.md");
    expect([canOpen(box), canOpen(kids[0] ?? box)]).toEqual([true, false]);
    expect(movedLoc({ kind: "folder", path: "Box/in" }, moved("Box", "Crate"))).toEqual({ kind: "folder", path: "Crate/in" });
  });
});
