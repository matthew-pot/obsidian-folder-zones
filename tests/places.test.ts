import { describe, expect, it } from "vitest";
import { cumulativeIncidence, forecast, type Spell } from "../src/core/forecast";
import { DAY, type Obj, type Zone } from "../src/core/types";
import { freeze } from "../src/service/archive";
import { plan, run, type Target } from "../src/service/moves";
import { followOrders, swapped, zoneOrder, type Order } from "../src/service/settings";
import type { Item } from "../src/service/zones";
import { ancestors, branches, canAdd, carried, contents, dueOf, groupRows, homeRows, orderId, outermost, parentOf, parseLoc, reordered, rootsByZone, row, sameLoc, viewOf, type Loc } from "../src/ui/places";
import { Clock, Rng } from "./helpers";
import { vault, type Vault } from "./memhost";

const at = (v: Vault, p: string): Item => {
  v.z.scan();
  const i = v.z.itemAt(p);
  if (!i) throw new Error(`no item ${p}`);
  return i;
};
const put = async (v: Vault, p: string, zone: Zone): Promise<void> => {
  const t: Target = { to: "zone", zone };
  const r = await run(v.z, plan(v.z, at(v, p), t), { gate: { lease_until: v.clock.now() + 5 * DAY, exit_criteria: "done when dry" } });
  if (!r.ok) throw new Error(r.reason.code);
  v.z.scan();
};
async function sample(): Promise<Vault> {
  const v = await vault(new Clock(), new Rng(3));
  v.host.put("Fence/one.md", "a #wood\n\n![[plan.png]]");
  v.host.put("Fence/Deep/two.md", "b");
  v.host.put("Bread.md", "c #food ![[loaf.png]]");
  v.host.put("loaf.png", "bytes");
  v.host.put("loose.md", "d");
  await put(v, "Fence", "projects");
  await put(v, "Bread.md", "resources");
  return v;
}

describe("場所の表示（§13）", () => {
  it("新しいものを作れるのは、凍結していない所だけ", async () => {
    const v = await sample();
    const ok = (l: Loc): boolean => canAdd(v.z, l) !== null;
    expect((["projects", "areas", "resources", "unsorted", "archives"] as const).map((zone) => ok({ kind: "zone", zone }))).toEqual([true, true, true, true, false]);
    expect(ok({ kind: "group", zone: "resources", by: "tag", value: "food" })).toBe(true);
    expect(ok({ kind: "group", zone: "archives", by: "month", value: "2026-01" })).toBe(false);
    expect(ok({ kind: "trash" })).toBe(false);
    expect(ok({ kind: "folder", path: "Nowhere" })).toBe(false);
    expect(ok({ kind: "folder", path: "Fence/Deep" })).toBe(true);
    const o = at(v, "Fence").obj as Obj;
    expect(canAdd(v.z, { kind: "folder", path: "Old name", id: o.id })).toMatchObject({ path: "Fence" });
    await freeze(v.z, o.id);
    v.z.scan();
    expect(ok({ kind: "folder", path: "Fence" })).toBe(false);
    expect(ok({ kind: "folder", path: "Fence/Deep" })).toBe(false);
  });
  it("フォルダと中身を一緒に選んだら、フォルダだけを動かす", async () => {
    const v = await sample();
    const r = (p: string): { key: string; item: Item } => ({ key: p, item: at(v, p) });
    expect(outermost([r("Fence"), r("Fence/one.md"), r("Fence/Deep/two.md"), r("Bread.md")]).map((x) => x.key)).toEqual(["Fence", "Bread.md"]);
    expect(outermost([r("Fence/one.md"), r("Bread.md")])).toHaveLength(2);
  });
  it("まとまりをつかむと、中の項目を1回ずつ運ぶ。ゾーンそのものは運ばない", async () => {
    const v = await sample();
    const [food] = groupRows(v.z, "resources", "tag");
    if (!food) throw new Error("no group");
    const bread = { key: at(v, "Bread.md").key, item: at(v, "Bread.md") };
    expect(carried(v.z, [food, bread]).map((r) => r.item?.path)).toEqual(["Bread.md"]);
    expect(carried(v.z, [{ key: "zone:projects", zone: "projects" }])).toEqual([]);
  });
  it("手で並べた順は、ゾーン、フォルダ、まとまりのどれでも効き、新しいものは最後に来る", async () => {
    const v = await sample();
    const names = (l: Loc): string[] => (contents(v.z, l)?.[0]?.rows ?? []).map((r) => r.group?.value ?? r.item?.path ?? "");
    const move = (l: Loc, from: number, to: number, after: boolean): void => {
      const rows = contents(v.z, l)?.[0]?.rows ?? [];
      const id = (n: number): string => orderId(rows[n] as (typeof rows)[number]);
      const ids = reordered(rows, new Set([id(from)]), id(to), after);
      const k = viewOf(v.z, l, rows.length).order;
      if (!ids || k === null) throw new Error("not moved");
      v.z.settings.orders[k] = { ids };
    };
    const unsorted: Loc = { kind: "zone", zone: "unsorted" };
    const before = names(unsorted);
    move(unsorted, 0, 1, true);
    expect(names(unsorted)).toEqual([...before].reverse());
    v.host.put("new.md", "e");
    v.z.scan();
    expect(names(unsorted)).toEqual([...before].reverse().concat("new.md"));
    const fence: Loc = { kind: "folder", path: "Fence" };
    expect(names(fence)).toEqual(["Fence/Deep", "Fence/one.md"]);
    move(fence, 1, 0, false);
    expect(names(fence)).toEqual(["Fence/one.md", "Fence/Deep"]);
    v.host.put("Oak.md", "f #tree #tree2");
    await put(v, "Oak.md", "resources");
    v.z.settings.views["zone:resources"] = { group: "tag" };
    const tags: Loc = { kind: "zone", zone: "resources" };
    const was = names(tags);
    move(tags, 2, 0, false);
    expect(names(tags)).toEqual([was[2], was[0], was[1]]);
    // ほかの並び順を選んでいる間は使わない
    (v.z.settings.orders["zone:resources:tag"] as Order).off = true;
    expect(names(tags)).toEqual(was);
  });
  it("ホームのゾーンも手で並べた順に従い、まとめ方の設定には左右されない", async () => {
    const v = await sample();
    v.host.put("Oak.md", "f #tree");
    await put(v, "Oak.md", "resources");
    const show = (zone: Zone): string[] => homeRows(v.z, zone, rootsByZone(v.z)[zone]).rows.map((r) => r.group?.value ?? r.item?.path ?? "");
    const loose = show("unsorted");
    expect(loose.length).toBeGreaterThan(1);
    v.z.settings.orders["zone:unsorted"] = { ids: [...loose].reverse() };
    expect(show("unsorted")).toEqual([...loose].reverse());
    const tags = show("resources");
    v.z.settings.views["zone:resources"] = { group: "folder" };
    v.z.settings.orders["zone:resources"] = { ids: ["x"] };
    expect(show("resources")).toEqual(tags);
    v.z.settings.orders["zone:resources:tag"] = { ids: [...tags].reverse() };
    expect(show("resources")).toEqual([...tags].reverse());
    v.z.settings.orders["zone:resources:tag"].off = true;
    expect(show("resources")).toEqual(tags);
  });
  it("複数の項目をまとめて差し込む。位置が変わらなければ何もしない", () => {
    const rows = ["a", "b", "c", "d"].map((key) => ({ key }));
    expect(reordered(rows, new Set(["a", "c"]), "d", true)).toEqual(["b", "d", "a", "c"]);
    expect(reordered(rows, new Set(["b", "d"]), "b", false)).toEqual(["a", "b", "d", "c"]);
    expect(reordered(rows, new Set(["b"]), "a", true)).toBeNull();
    expect(reordered(rows, new Set(["b"]), "gone", true)).toBeNull();
  });
  it("名前が変わっても、手で並べた順を保つ", () => {
    const orders: Record<string, Order> = { "zone:unsorted": { ids: ["Old", "Older.md"] }, "folder:Old/Sub": { ids: ["Old/Sub/x.md"], off: true } };
    expect(followOrders(orders, "Old", "New")).toBe(true);
    expect(orders).toEqual({ "zone:unsorted": { ids: ["New", "Older.md"] }, "folder:New/Sub": { ids: ["New/Sub/x.md"], off: true } });
    expect(followOrders(orders, "Old", "New")).toBe(false);
  });
  it("ゾーンの位置は、入れ替えても5つそろう", () => {
    expect(swapped(zoneOrder([]), "unsorted", "projects")).toEqual(["unsorted", "areas", "resources", "archives", "projects"]);
    expect(zoneOrder(["areas", "areas", "nowhere" as Zone])).toEqual(["areas", "projects", "resources", "archives", "unsorted"]);
  });
  it("どの項目も、ちょうど1つのゾーンに出る", async () => {
    const v = await sample();
    const all = Object.entries(rootsByZone(v.z)).flatMap(([zone, l]) => l.map((i) => `${zone}:${i.path}`)).sort();
    expect(all).toEqual(["projects:Fence", "resources:Bread.md", "unsorted:loaf.png", "unsorted:loose.md"]);
  });
  it("上の階層と、ツリーで開く祖先", async () => {
    const v = await sample();
    expect(ancestors(v.z, "Fence/Deep/two.md")).toEqual({ zone: "projects", folders: ["Fence", "Fence/Deep"] });
    const up = parentOf(v.z, { kind: "folder", path: "Fence/Deep" });
    expect(up).toMatchObject({ kind: "folder", path: "Fence" });
    expect(up && parentOf(v.z, up)).toEqual({ kind: "zone", zone: "projects" });
  });
  it("フォルダは名前が変わっても識別子でたどれ、無くなれば null になる", async () => {
    const v = await sample();
    const id = at(v, "Fence").obj?.id ?? "";
    await v.z.move("Fence", "Gate");
    expect(contents(v.z, { kind: "folder", path: "Fence", id })?.[0]?.rows.map((r) => r.item?.path).sort()).toEqual(["Gate/Deep", "Gate/one.md"]);
    expect(contents(v.z, { kind: "folder", path: "Nowhere" })?.[0]?.rows ?? []).toEqual([]);
  });
  it("タグでまとめると、タグの無いものは最後に並ぶ", async () => {
    const v = await sample();
    await put(v, "loose.md", "resources");
    expect(groupRows(v.z, "resources", "tag").map((r) => r.group?.value)).toEqual(["food", ""]);
  });
  it("ファイルがまだ届いていないフォルダがあっても、同じノートを二重に並べない", async () => {
    const v = await sample();
    v.host.put("Old/x.md", "x");
    await put(v, "Old", "resources");
    v.host.files.delete("Old/x.md");
    v.host.files.delete("Old/Old.md");
    v.host.folders.delete("Old");
    v.z.scan();
    expect(rootsByZone(v.z).resources.some((i) => i.missing)).toBe(true);
    expect(groupRows(v.z, "resources", "tag").map((r) => [r.group?.value, r.group?.count])).toEqual([["food", 1], ["", 1]]);
  });
  it("保存された画面の状態が壊れていても、読み込みで落ちない", () => {
    for (const x of [null, 1, "x", {}, { kind: "zone", zone: "?" }, { kind: "folder" }, { kind: "folder", path: 3 }]) expect(parseLoc(x)).toBeNull();
    expect(parseLoc({ kind: "zone", zone: "areas" })).toEqual({ kind: "zone", zone: "areas" });
    expect(sameLoc({ kind: "zone", zone: "areas" }, { kind: "zone", zone: "projects" })).toBe(false);
  });
});

describe("凍結の添付（§8.4）", () => {
  it("参照先のノートに埋め込まれた画像も、当時の内容で残る", async () => {
    const v = await sample();
    v.host.links = (p) => (p === "Fence/one.md" ? [{ path: "Bread.md", embed: false }] : p === "Bread.md" ? [{ path: "loaf.png", embed: true }] : []) as ReturnType<typeof v.host.links>;
    const o = at(v, "Fence").obj as Obj;
    expect((await freeze(v.z, o.id, "DONE")).ok).toBe(true);
    v.host.put("loaf.png", "changed");
    const m = await v.z.cas.getManifest(v.z.model.get(o.id)?.frozen_hash ?? "");
    const x = m?.ext?.find((e) => e.path === "loaf.png");
    expect(x && new TextDecoder().decode((await v.z.cas.getContent(x)) ?? undefined)).toBe("bytes");
  });
});

describe("完了の見込み（§8.2）", () => {
  const s = (days: number, end: Spell["end"]): Spell => ({ days, end });
  it("打ち切りが無ければ、ただの割合になる", () => {
    const r = cumulativeIncidence([s(1, "DONE"), s(2, "DROPPED"), s(3, "DONE"), s(9, "DONE")], 5);
    expect([r.done, r.dropped].map((x) => x.toFixed(4))).toEqual(["0.5000", "0.2500"]);
  });
  it("続行中のものは、分母から抜けた分だけ重みが移る", () => {
    const r = cumulativeIncidence([s(1, null), s(2, "DONE"), s(3, "DONE")], 5);
    expect(r.done).toBeCloseTo(1);
  });
  it("完了が5件に満たないうちは、数字を出さない", () => {
    expect(forecast([1, 2, 3, 4].map((d) => s(d, "DONE")), 9)).toBeNull();
    expect(forecast([1, 2, 3, 4, 5].map((d) => s(d, "DONE")), 9)?.done).toBeCloseTo(1);
  });
});

describe("端末（§4.2）", () => {
  it("使わなくなった端末を外すと、受領を待つ相手から消える", async () => {
    const v = await sample();
    const [me] = v.z.engine.activeDevices();
    expect(v.z.engine.activeDevices()).toHaveLength(1);
    expect((await v.z.engine.retire("dev-ffffffff")).ok).toBe(false);
    expect(v.z.engine.activeDevices()).toEqual([me]);
  });
});

describe("期限の表示", () => {
  it("Project だけに期限があり、中のノートと、ほかのゾーンへ移した後には無い", async () => {
    const v = await vault(new Clock(), new Rng(5));
    v.host.put("Fence/plan.md", "x");
    v.z.scan();
    const due = (p: string) => dueOf({ key: p, item: v.z.itemAt(p) as Item });
    const move = async (zone: Zone): Promise<void> => {
      const r = await run(v.z, plan(v.z, v.z.itemAt("Fence") as Item, { to: "zone", zone }, "move"), { gate: { lease_until: lease, exit_criteria: "all posts painted" }, outcome: "DONE" });
      if (!r.ok) throw new Error(r.reason.code);
      v.z.scan();
    };
    const lease = v.clock.now() + 5 * DAY;
    expect(due("Fence")).toBeNull();
    await move("projects");
    expect(due("Fence")).toBe(lease);
    expect(due("Fence/plan.md")).toBeNull();
    await move("areas");
    expect(due("Fence")).toBeNull();
  });
});

describe("ホームの枝", () => {
  const show = (v: Vault, told: Record<string, boolean> = {}): string[] =>
    branches(v.z, rootsByZone(v.z).areas.map(row), (k) => told[k]).map((b) => `${"-".repeat(b.depth)}${b.row.item?.path}${b.can ? (b.open ? " v" : " >") : ""}`);
  it("サブフォルダを枝にして、直下だけを初めから見せる", async () => {
    const v = await vault(new Clock(), new Rng(5));
    await v.host.write("Home/Garden/Beds/plan.md", new TextEncoder().encode("x"));
    await v.host.write("Home/Kitchen/list.md", new TextEncoder().encode("x"));
    await v.host.write("Home/top.md", new TextEncoder().encode("x"));
    v.z.scan();
    await run(v.z, plan(v.z, v.z.itemAt("Home") as Item, { to: "zone", zone: "areas" }, "move"), {});
    v.z.scan();
    expect(show(v)).toEqual(["Home v", "-Home/Garden >", "-Home/Kitchen"]);
    expect(show(v, { "Home/Garden": true })).toEqual(["Home v", "-Home/Garden v", "--Home/Garden/Beds", "-Home/Kitchen"]);
    expect(branches(v.z, rootsByZone(v.z).areas.map(row), () => undefined, false).map((b) => b.open)).toEqual([false]);
    expect(show(v, { Home: false, "Home/Garden": true })).toEqual(["Home >"]);
  });
});
