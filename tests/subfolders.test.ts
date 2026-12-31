import { describe, expect, it } from "vitest";
import { check, type RemindRules } from "../src/core/remind";
import { DAY, type Obj, type Zone } from "../src/core/types";
import { purge } from "../src/service/archive";
import { plan, restore, run } from "../src/service/moves";
import { DEFAULTS, followPaths, readSettings, type Settings } from "../src/service/settings";
import { activeSubs, canDue, checkLost, ensure, LOST_AFTER, missingSubs, prune, recordOf, setDue } from "../src/service/subfolders";
import type { Item } from "../src/service/zones";
import { badges, dueOf, inFolder, row, sortItems, sortsFor } from "../src/ui/places";
import { Clock, Rng } from "./helpers";
import { vault, type Vault } from "./memhost";

const S = (o: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULTS), ...o });
const at = (v: Vault, p: string): Item => v.z.itemAt(p) as Item;
const due = (v: Vault, p: string): number | null => dueOf(row(at(v, p)));
async function move(v: Vault, p: string, zone: Zone, lease = v.clock.now() + 40 * DAY): Promise<void> {
  const r = await run(v.z, plan(v.z, at(v, p), { to: "zone", zone }, "move"), { gate: { lease_until: lease, exit_criteria: "done" }, outcome: "DONE" });
  if (!r.ok) throw new Error(r.reason.code);
  v.z.scan();
}
async function sample(zone: Zone): Promise<Vault> {
  const v = await vault(new Clock(), new Rng(5));
  v.host.put("Garden/Fence/draft.md", "x");
  v.host.put("Garden/Fence/Posts/raw.md", "x");
  v.host.put("Garden/Pond/slides.pdf", "x");
  v.host.put("Garden/Pond/notes.md", "x");
  v.host.put("Garden/top.md", "x");
  v.z.scan();
  if (zone !== "unsorted") await move(v, "Garden", zone);
  return v;
}

describe("サブフォルダの記録", () => {
  it("壊れた記録を除いて読む", () => {
    const s = readSettings({ subfolders: { a: { path: "X/Y", due: 5 }, b: { path: "X/Z", due: "soon" }, c: { due: 1 }, d: null, e: { path: "" } } });
    expect(s.subfolders).toEqual({ a: { path: "X/Y", due: 5 }, b: { path: "X/Z" } });
    expect(readSettings({ subfolders: [] }).subfolders).toEqual({});
  });
  it("改名と移動を追い、識別子は変えない", () => {
    const s = S();
    setDue(s, "Garden/Fence", 9, "e");
    expect(followPaths(s, "Garden", "Yard")).toBe(true);
    expect(recordOf(s, "Yard/Fence")).toEqual(["e", { path: "Yard/Fence", due: 9 }]);
    expect(followPaths(s, "Yard/Fen", "Yard/Z")).toBe(false);
  });
  it("移った先に行方の分からない記録があれば、動いてきた方を採り、リマインダーはまとめる", () => {
    const s = S({ subfolders: { old: { path: "A/New", due: 1 }, mv: { path: "A/Old", due: 2 } }, reminders: [{ id: "r", obj: "old", at: 3 }] });
    followPaths(s, "A/Old", "A/New");
    expect(s.subfolders).toEqual({ mv: { path: "A/New", due: 2 } });
    expect(s.reminders[0]?.obj).toBe("mv");
  });
  it("期限を消しても、リマインダーがある間は残し、無くなれば片付ける", () => {
    const s = S();
    expect(ensure(s, "A/B", "x")).toBe("x");
    expect(ensure(s, "A/B", "y")).toBe("x");
    s.reminders = [{ id: "r", obj: "x", at: 1 }];
    setDue(s, "A/B", 5, "z");
    setDue(s, "A/B", null, "z");
    prune(s);
    expect(s.subfolders).toEqual({ x: { path: "A/B" } });
    s.reminders = [];
    prune(s);
    expect(s.subfolders).toEqual({});
  });
});

describe("サブフォルダの期限", () => {
  it("どのゾーンでも、どの深さでも、親と別の期限を持てる", async () => {
    for (const zone of ["projects", "areas", "resources", "unsorted"] as Zone[]) {
      const v = await sample(zone);
      const now = v.clock.now();
      setDue(v.z.settings, "Garden/Fence", now + 90 * DAY, "e");
      setDue(v.z.settings, "Garden/Fence/Posts", now - 2 * DAY, "d");
      expect(due(v, "Garden/Fence")).toBe(now + 90 * DAY);
      expect(badges(v.z, at(v, "Garden/Fence"))).toEqual([{ kind: "left", n: 90 }]);
      expect(badges(v.z, at(v, "Garden/Fence/Posts"))[0]).toEqual({ kind: "overdue", n: 2 });
      expect(due(v, "Garden/Pond")).toBeNull();
      expect(activeSubs(v.z).map((x) => [x.id, x.name, x.top])).toEqual([["e", "Fence", "Garden"], ["d", "Posts", "Garden"]]);
    }
  });
  it("最上位のフォルダとノートには付けられない", async () => {
    const v = await sample("areas");
    expect(["Garden", "Garden/top.md", "Garden/Fence"].map((p) => canDue(v.z, at(v, p)))).toEqual([false, false, true]);
  });
  it("アーカイブ中は止め、戻すと再開する", async () => {
    const v = await sample("areas");
    setDue(v.z.settings, "Garden/Fence", v.clock.now() + DAY, "e");
    await move(v, "Garden", "archives");
    expect([due(v, "Garden/Fence"), activeSubs(v.z), canDue(v.z, at(v, "Garden/Fence"))]).toEqual([null, [], false]);
    expect(missingSubs(v.z)).toEqual([]);
    await move(v, "Garden", "resources");
    expect(activeSubs(v.z)).toHaveLength(1);
  });
  it("ゴミ箱に入れると止まる。PDF が入っていても同じ", async () => {
    const v = await sample("areas");
    setDue(v.z.settings, "Garden/Pond", v.clock.now() + DAY, "t");
    setDue(v.z.settings, "Garden/Fence", v.clock.now() + DAY, "e");
    const r = await run(v.z, plan(v.z, at(v, "Garden/Pond"), { to: "trash" }, "move"));
    expect(r.ok).toBe(true);
    v.z.scan();
    expect(activeSubs(v.z).map((x) => x.id)).toEqual(["e"]);
    if (r.ok) await r.undo?.();
    v.z.scan();
    expect(activeSubs(v.z)).toHaveLength(2);
    await run(v.z, plan(v.z, at(v, "Garden"), { to: "trash" }, "move"));
    v.z.scan();
    expect(activeSubs(v.z)).toEqual([]);
  });
  const trash = async (v: Vault, p: string) => {
    const r = await run(v.z, plan(v.z, at(v, p), { to: "trash" }, "move"));
    v.z.scan();
    return r;
  };
  const objOf = (v: Vault, p: string): Obj => v.z.objAt(p) as Obj;
  it("ゴミ箱に入れたフォルダの中身を完全に削除すると、期限とリマインダーも消える", async () => {
    const v = await sample("areas");
    const s = v.z.settings;
    let saved = 0;
    v.z.saveSoon = () => void saved++;
    for (const [p, id] of [["Garden/Fence", "e"], ["Garden/Fence/Posts", "d"], ["Garden/Pond", "t"]] as const) setDue(s, p, v.clock.now() + DAY, id);
    s.reminders = [{ id: "r", obj: "d", at: v.clock.now() + DAY }];
    await trash(v, "Garden/Fence");
    expect(readSettings(structuredClone(s)).subfolders.e?.trashed).toBe(true);
    await purge(v.z, objOf(v, "Garden/Fence/Posts/raw.md"), false);
    expect(Object.keys(s.subfolders)).toEqual(["e", "t"]);
    expect(s.reminders).toEqual([]);
    expect(activeSubs(v.z).map((x) => x.id)).toEqual(["t"]);
    await purge(v.z, objOf(v, "Garden/Fence/draft.md"), false);
    expect(v.host.entry("Garden/Fence")?.folder).toBe(true);
    expect(Object.keys(s.subfolders)).toEqual(["t"]);
    expect(saved).toBeGreaterThan(0);
    // 残った空のフォルダには、新しい期限を付けられる
    expect(canDue(v.z, at(v, "Garden/Fence"))).toBe(true);
  });
  it("PDF だけが残っても、期限は戻らない", async () => {
    const v = await sample("resources");
    setDue(v.z.settings, "Garden/Pond", v.clock.now() + DAY, "t");
    await trash(v, "Garden/Pond");
    await purge(v.z, objOf(v, "Garden/Pond/notes.md"), false);
    expect(v.host.entry("Garden/Pond/slides.pdf")).not.toBeNull();
    expect([due(v, "Garden/Pond"), v.z.settings.subfolders]).toEqual([null, {}]);
  });
  it("中のノートだけを捨てて完全に削除しても、使っているフォルダの期限は残る", async () => {
    const v = await sample("areas");
    const when = v.clock.now() + DAY;
    setDue(v.z.settings, "Garden/Pond", when, "t");
    await trash(v, "Garden/Pond/notes.md");
    expect(due(v, "Garden/Pond")).toBe(when);
    await purge(v.z, objOf(v, "Garden/Pond/notes.md"), false);
    expect(due(v, "Garden/Pond")).toBe(when);
  });
  it("ゴミ箱から1つでも戻せば、期限も戻る。その取り消しで再び止まる", async () => {
    const v = await sample("areas");
    const when = v.clock.now() + DAY;
    setDue(v.z.settings, "Garden/Fence", when, "e");
    await trash(v, "Garden/Fence");
    const r = await restore(v.z, objOf(v, "Garden/Fence/Posts/raw.md"));
    v.z.scan();
    expect([due(v, "Garden/Fence"), v.z.settings.subfolders.e?.trashed]).toEqual([when, undefined]);
    if (r.ok) await r.undo?.();
    v.z.scan();
    expect(due(v, "Garden/Fence")).toBeNull();
  });
  it("メインフォルダごと完全に削除したら記録も消し、見つからないとは知らせない", async () => {
    const v = await sample("areas");
    setDue(v.z.settings, "Garden/Fence", v.clock.now() + DAY, "e");
    await trash(v, "Garden");
    await purge(v.z, v.z.folderObj("Garden") as Obj, false);
    expect(v.host.entry("Garden")).toBeNull();
    expect([v.z.settings.subfolders, missingSubs(v.z)]).toEqual([{}, []]);
  });
  it("ノートの無いフォルダを削除したら、記録も消す", async () => {
    const v = await sample("areas");
    v.host.put("Garden/Photos/a.png", "x");
    v.z.scan();
    setDue(v.z.settings, "Garden/Photos", v.clock.now() + DAY, "p");
    expect(plan(v.z, at(v, "Garden/Photos"), { to: "trash" }, "move").verb).toBe("delete");
    await trash(v, "Garden/Photos");
    expect([v.z.settings.subfolders, missingSubs(v.z)]).toEqual([{}, []]);
  });
  it("後から入ったノートのためにメインフォルダが残っても、消えた分の期限は戻らない", async () => {
    const v = await sample("areas");
    setDue(v.z.settings, "Garden/Fence", v.clock.now() + DAY, "e");
    setDue(v.z.settings, "Garden/Pond", v.clock.now() + DAY, "t");
    await trash(v, "Garden");
    v.host.put("Garden/Pond/later.md", "x");
    v.z.scan();
    await purge(v.z, v.z.folderObj("Garden") as Obj, false);
    expect(v.host.entry("Garden/Pond/later.md")).not.toBeNull();
    expect(Object.keys(v.z.settings.subfolders)).toEqual(["t"]);
  });
  it("最上位へ切り出している間は使わず、Project だった頃の期限も中では出さない", async () => {
    const v = await sample("resources");
    const own = v.clock.now() + 3 * DAY;
    setDue(v.z.settings, "Garden/Fence", own, "e");
    const from = "Garden/Fence";
    await move(v, from, "projects");
    const top = v.z.host.list().find((f) => f.folder && f.path.endsWith("Fence"))?.path ?? "";
    followPaths(v.z.settings, from, top);
    expect(at(v, top).root).toBe(true);
    expect(due(v, top)).toBe(v.clock.now() + 40 * DAY);
    expect(activeSubs(v.z)).toEqual([]);
    const back = await run(v.z, plan(v.z, at(v, top), { to: "folder", path: "Garden" }, "move"));
    expect(back.ok).toBe(true);
    v.z.scan();
    const now = v.z.host.list().find((f) => f.folder && f.path.endsWith("Fence"))?.path ?? "";
    expect([now, at(v, now)?.root]).toEqual([from, false]);
    expect(due(v, now)).toBeNull();
    followPaths(v.z.settings, top, now);
    expect(due(v, now)).toBe(own);
  });
  it("期限のあるサブフォルダがあれば、期限の順に並べられる", async () => {
    const v = await sample("areas");
    const loc = { kind: "folder", path: "Garden" } as const;
    expect(sortsFor(v.z, loc)).not.toContain("lease");
    setDue(v.z.settings, "Garden/Pond", v.clock.now() + DAY, "t");
    expect(sortsFor(v.z, loc)).toContain("lease");
    expect(sortItems(v.z, inFolder(v.z, "Garden"), "lease", false).map((i) => i.name)).toEqual(["Pond", "Fence", "top"]);
  });
  it("改名しても、同じ通知を繰り返さない", async () => {
    const v = await sample("areas");
    const rules: RemindRules = { remind: true, remindDays: [1], remindTime: "00:00", remindOverdue: false };
    const all = () => activeSubs(v.z).map((x) => ({ id: x.id, lease: x.due }));
    setDue(v.z.settings, "Garden/Fence", v.clock.now() + DAY / 2, "e");
    const first = check(all(), [], rules, null, v.clock.now(), true);
    expect(first.alerts).toHaveLength(1);
    await v.host.rename("Garden/Fence", "Garden/Gate");
    followPaths(v.z.settings, "Garden/Fence", "Garden/Gate");
    v.z.scan();
    expect(activeSubs(v.z).map((x) => x.name)).toEqual(["Gate"]);
    expect(check(all(), [], rules, first.seen, v.clock.now() + 1, true).alerts).toEqual([]);
  });
});

describe("見つからないフォルダ", () => {
  it("外で改名されたら消さずに残し、同じパスに戻れば再び使う", async () => {
    const v = await sample("areas");
    setDue(v.z.settings, "Garden/Fence", v.clock.now() + DAY, "e");
    await v.host.rename("Garden/Fence", "Garden/Gate");
    v.z.scan();
    expect([activeSubs(v.z), missingSubs(v.z).map((x) => x.id)]).toEqual([[], ["e"]]);
    await v.host.rename("Garden/Gate", "Garden/Fence");
    v.z.scan();
    expect([activeSubs(v.z).length, missingSubs(v.z)]).toEqual([1, []]);
  });
  it("10分続けて見つからないときに、1回だけ知らせる。起動のたびに待ち直す", () => {
    const gone = [{ id: "e", path: "A/B" }];
    const a = checkLost(gone, null, 0, true);
    expect(a.tell).toEqual([]);
    const restarted = checkLost(gone, a.lost, LOST_AFTER, true);
    expect(restarted.tell).toEqual([]);
    const b = checkLost(gone, restarted.lost, 2 * LOST_AFTER, false);
    expect(b.tell).toEqual(["e"]);
    expect(checkLost(gone, b.lost, 9 * LOST_AFTER, false).tell).toEqual([]);
    expect(checkLost(gone, b.lost, 9 * LOST_AFTER, true).lost).toEqual(b.lost);
    expect(checkLost([], b.lost, 9 * LOST_AFTER, false).lost).toEqual({});
  });
});
