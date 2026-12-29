import { describe, expect, it } from "vitest";
import { checkInvariants } from "../src/core/checkpoint";
import { K } from "../src/core/projection";
import { DAY, ZONES, type Obj } from "../src/core/types";
import { dehydrate, freeze, freezeScope, forkArchive, pendingPurges, purge, rehydrate, unfreeze, scrub } from "../src/service/archive";
import { create, notesOf, plan, restore, run, tagNotes, trashRoots, type Mode, type Plan, type Target } from "../src/service/moves";
import { act, reconcile } from "../src/service/reconcile";
import type { Item, Zones } from "../src/service/zones";
import { Clock, Rng } from "./helpers";
import { syncFiles, vault, type Vault } from "./memhost";

const at = (z: Zones, p: string): Item => {
  z.scan();
  const i = z.itemAt(p);
  if (!i) throw new Error(`no item ${p}`);
  return i;
};
const gate = (v: Vault) => ({ lease_until: v.clock.now() + 10 * DAY, exit_criteria: "all pages reviewed" });
async function go(v: Vault, p: string, t: Target, mode: Mode = "move") {
  const pl = plan(v.z, at(v.z, p), t, mode);
  const r = await run(v.z, pl, { gate: gate(v), outcome: "DONE" });
  if (!r.ok) throw new Error(`${p} ${JSON.stringify(t)} ${r.reason.code}`);
  v.z.scan();
  return r;
}
const zone = (z: (typeof ZONES)[number]): Target => ({ to: "zone", zone: z });
const state = (v: Vault, p: string): string => at(v.z, p).state;
/** PART_OF がファイルの場所と一致するか */
function placesAgree(z: Zones): string[] {
  z.scan();
  return z.model.live().filter((o) => {
    const p = z.path(o.id);
    if (!p || o.kind === "FOLDER") return false;
    const want = z.containerAt(p, o.id);
    return want !== undefined && (want?.id ?? null) !== o.container;
  }).map((o) => z.path(o.id) ?? "");
}
async function settle(...vs: Vault[]): Promise<void> {
  for (let i = 0; i < 4; i++) {
    for (const v of vs) {
      v.clock.t += 60_001;
      await v.z.engine.poll();
      await reconcile(v.z);
    }
    if (vs[1]) syncFiles(vs[0] as Vault, vs[1]);
  }
  for (const v of vs) await v.z.engine.poll();
}

describe("分類と移動（§13.7）", () => {
  it("ゾーンを変えてもファイルは動かず、フォルダへ入れると動く", async () => {
    const v = await vault(new Clock(), new Rng(1));
    v.host.put("Garden/plan.md", "Soil first.\n");
    v.host.put("Garden/map.png", "x");
    v.host.put("seeds.md", "---\ntags: [plants]\n---\nTomato\n");
    expect(state(v, "Garden")).toBe("INBOX");
    expect(v.host.files.has("Garden/Garden.md")).toBe(false);
    await go(v, "Garden", zone("areas"));
    expect(state(v, "Garden")).toBe("AREA");
    expect(state(v, "Garden/plan.md")).toBe("AREA");
    expect(v.host.fm("Garden/Garden.md")?.[K.kind]).toBe("folder");
    expect(v.host.fm("Garden/plan.md")?.[K.state]).toBe("MEMBER");
    expect(v.host.text("Garden/plan.md").endsWith("---\nSoil first.\n")).toBe(true);
    const r = await go(v, "seeds.md", { to: "folder", path: "Garden" });
    expect(v.host.files.has("Garden/seeds.md")).toBe(true);
    expect(at(v.z, "Garden/seeds.md").obj?.container).toBe(at(v.z, "Garden").obj?.id);
    expect(v.host.fm("Garden/seeds.md")?.tags).toEqual(["plants"]);
    expect(await r.undo?.()).toBe(true);
    expect(v.host.files.has("seeds.md")).toBe(true);
    expect(placesAgree(v.z)).toEqual([]);
  });
  it("サブフォルダを作り、空のままなら取り消せる。中身があれば捨てない", async () => {
    const v = await vault(new Clock(), new Rng(2));
    v.host.put("Course/c.md", "c");
    await go(v, "Course", zone("areas"));
    const make = async (title: string): Promise<() => Promise<boolean>> => {
      const r = await create(v.z, { title, folder: "Course", asFolder: true });
      if (!r.ok) throw new Error(r.reason.code);
      expect(v.host.entry(r.path)?.folder).toBe(true);
      return r.undo;
    };
    const first = await make("week1");
    expect(at(v.z, "Course/week1").root).toBe(false);
    expect(await first()).toBe(true);
    expect(v.host.entry("Course/week1")).toBeNull();
    const second = await make("week1");
    v.host.put("Course/week1/a.md", "a");
    v.z.scan();
    expect(await second()).toBe(false);
    expect(v.host.files.has("Course/week1/a.md")).toBe(true);
    await make("WEEK1");
    expect(v.host.list().filter((f) => /^Course\/week1/i.test(f.path) && f.folder).length).toBe(2);
  });
  it("ゾーンに作った最上位フォルダも、後から入れたものがあれば取り消さない", async () => {
    const v = await vault(new Clock(), new Rng(2));
    const make = async (title: string): Promise<{ path: string; undo: () => Promise<boolean> }> => {
      const r = await create(v.z, { title, zone: "areas", asFolder: true });
      if (!r.ok) throw new Error(r.reason.code);
      return r;
    };
    const a = await make("Kitchen");
    expect(state(v, "Kitchen")).toBe("AREA");
    expect(await a.undo()).toBe(true);
    const b = await make("Attic");
    v.host.put("Attic/box.md", "x");
    v.z.scan();
    expect(await b.undo()).toBe(false);
    expect(at(v.z, "Attic").obj?.discarded_at).toBeNull();
    expect(v.host.files.has("Attic/box.md")).toBe(true);
  });
  it("下位のフォルダを切り出し、取り消すと元に戻る", async () => {
    const v = await vault(new Clock(), new Rng(2));
    v.host.put("Course/week1/a.md", "a");
    v.host.put("Course/week1/b.md", "b");
    v.host.put("Course/c.md", "c");
    await go(v, "Course", zone("areas"));
    const r = await go(v, "Course/week1", zone("projects"));
    expect(state(v, "week1")).toBe("PROJECT");
    expect(at(v.z, "week1/a.md").obj?.container).toBe(at(v.z, "week1").obj?.id);
    expect(await r.undo?.()).toBe(true);
    expect(at(v.z, "Course/week1/a.md").obj?.container).toBe(at(v.z, "Course").obj?.id);
    // 戻したフォルダが、ゴミ箱の扱いで一覧から消えない
    expect(at(v.z, "Course/week1").obj).toMatchObject({ state: "MEMBER", discarded_at: null, container: at(v.z, "Course").obj?.id });
    expect(placesAgree(v.z)).toEqual([]);
    expect(checkInvariants(v.z.engine.db)).toEqual([]);
  });
  it("最上位フォルダを入れ子にして戻しても、識別子・属性・統括が残る", async () => {
    const v = await vault(new Clock(), new Rng(3));
    v.host.put("Home/x.md", "x");
    v.host.put("Paint/y.md", "y");
    v.host.put("Box/z.md", "z");
    await go(v, "Home", zone("areas"));
    await go(v, "Paint", zone("projects"));
    await go(v, "Box", zone("resources"));
    await go(v, "Paint", { to: "folder", path: "Home" }); // Project を Area に落とすと統括
    const id = at(v.z, "Paint").obj?.id;
    expect(v.z.model.area(id ?? "")?.title).toBe("Home");
    expect(v.host.fm("Paint/Paint.md")?.[K.area]).toBe("[[Home]]");
    const r = await go(v, "Paint", { to: "folder", path: "Box" });
    expect(at(v.z, "Box/Paint/y.md").obj?.container).toBe(at(v.z, "Box").obj?.id);
    expect(v.z.model.area(id ?? "")).toBeUndefined();
    expect(await r.undo?.()).toBe(true);
    const o = at(v.z, "Paint").obj as Obj;
    expect([o.id, o.state, o.exit_criteria]).toEqual([id, "PROJECT", "all pages reviewed"]);
    expect(v.z.model.area(o.id)?.title).toBe("Home");
    expect(at(v.z, "Paint/y.md").obj?.container).toBe(o.id);
  });
  it("参照・複製・廃棄と、断る理由", async () => {
    const v = await vault(new Clock(), new Rng(4));
    v.host.put("Trip/plan.md", "see [[guide]]");
    v.host.put("guide.md", "g");
    await go(v, "Trip", zone("projects"));
    await go(v, "guide.md", zone("resources"));
    await go(v, "guide.md", { to: "folder", path: "Trip" }, "copy");
    const g = at(v.z, "guide.md");
    expect(v.z.model.users(g.obj?.id ?? "")).toHaveLength(1);
    expect(plan(v.z, g, { to: "trash" }).reason?.code).toBe("RESOURCE_IN_USE");
    expect(plan(v.z, g, zone("unsorted")).reason?.code).toBe("RESOURCE_IN_USE");
    expect(plan(v.z, at(v.z, "Trip"), { to: "folder", path: "Trip" }).reason?.code).toBe("INTO_ITSELF");
    const copy = await go(v, "Trip", zone("resources"), "copy");
    expect(state(v, "Trip-2")).toBe("RESOURCE");
    expect(at(v.z, "Trip-2/plan.md").obj?.id).not.toBe(at(v.z, "Trip/plan.md").obj?.id);
    expect(await copy.undo?.()).toBe(true);
    const d = await go(v, "Trip", { to: "trash" });
    expect(trashRoots(v.z).map((o) => o.title)).toContain("Trip");
    expect(v.host.fm("Trip/plan.md")?.[K.discarded]).toBeTruthy();
    expect(await d.undo?.()).toBe(true);
    expect(v.host.fm("Trip/plan.md")?.[K.discarded]).toBeUndefined();
  });

  it("画面の判定と、実際に適用できるかが一致する（§13.14 の 7）", async () => {
    for (let seed = 1; seed <= 6; seed++) {
      const rng = new Rng(seed);
      const v = await vault(new Clock(), rng);
      for (const d of ["A", "B", "C", "D"]) {
        v.host.put(`${d}/${d.toLowerCase()}1.md`, `one ${d}`);
        v.host.put(`${d}/sub/${d.toLowerCase()}2.md`, "two");
        v.host.put(`${d}/${d}.png`, "img");
      }
      for (const n of ["n1", "n2", "n3"]) v.host.put(`${n}.md`, n);
      let tried = 0;
      let accepted = 0;
      for (let i = 0; i < 90; i++) {
        v.z.scan();
        const items = v.host.list().flatMap((f) => v.z.item(f) ?? []).filter((x) => x.obj?.discarded_at == null);
        const it = rng.pick(items);
        const dirs = v.host.list().filter((f) => f.folder);
        const t: Target = rng.next() < 0.6 ? zone(rng.pick(ZONES)) : rng.next() < 0.75 ? { to: "folder", path: rng.pick(dirs).path } : { to: "trash" };
        const mode: Mode = rng.next() < 0.2 ? "copy" : "move";
        const p: Plan = plan(v.z, it, t, mode);
        tried++;
        if (!p.ok) continue;
        accepted++;
        const r = await run(v.z, p, { gate: gate(v), outcome: "DONE" });
        expect(r.ok, `種${seed} ${it.path} ${JSON.stringify(t)} ${mode} ${r.ok ? "" : r.reason.code}`).toBe(true);
        v.clock.t += 1000;
        if (r.ok && r.undo && rng.next() < 0.35) expect(await r.undo(), `取り消し 種${seed} ${it.path} ${JSON.stringify(t)} ${mode} ${p.verb}`).toBe(true);
        expect(checkInvariants(v.z.engine.db)).toEqual([]);
        expect(placesAgree(v.z), `場所 種${seed} ${it.path} ${JSON.stringify(t)} ${mode}`).toEqual([]);
      }
      expect(accepted).toBeGreaterThan(tried / 5);
    }
  });
});

describe("凍結（§8.4、§8.5、§7.3）", () => {
  async function frozen(seed: number): Promise<Vault> {
    const v = await vault(new Clock(), new Rng(seed), { dehydrate: true });
    v.host.put("Talk/draft.md", "---\ntags: [x]\n---\r\nHello [[ref]] ![[pic.png]]\n");
    v.host.put("Talk/data.csv", "1,2");
    v.host.put("ref.md", "reference v1");
    v.host.put("pic.png", "png");
    await go(v, "ref.md", zone("resources"));
    await go(v, "Talk", zone("projects"));
    await go(v, "Talk", zone("archives"));
    return v;
  }
  it("当時の参照先ごと残り、解いても履歴が残る", async () => {
    const v = await frozen(5);
    const o = at(v.z, "Talk").obj as Obj;
    expect(o.state).toBe("ARCHIVE");
    const m = await v.z.manifest(o.frozen_hash ?? "");
    expect(m?.ext?.map((x) => x.path)).toEqual(["Talk/data.csv", "pic.png"]);
    const pins = v.z.model.pins(v.z.model.snapshots(o.id)[0]?.op ?? "");
    expect(pins.map((p) => p.via)).toEqual(["BODY_LINK"]);
    v.host.put("ref.md", v.host.text("ref.md").replace("v1", "v2"));
    const old = await v.z.manifest(pins[0]?.hash ?? "");
    expect(new TextDecoder().decode((await v.z.cas.getContent(old?.body ?? { len: 0, chunks: [] })) ?? undefined)).toBe("reference v1");
    expect((await unfreeze(v.z, o, "PROJECT", gate(v))).ok).toBe(true);
    expect(v.z.model.snapshots(o.id)[0]?.reopened).toBeTruthy();
    expect(v.host.text("Talk/draft.md").endsWith("Hello [[ref]] ![[pic.png]]\n")).toBe(true);
  });
  it("凍結中の改変は、隔離してから元に戻す", async () => {
    const v = await frozen(6);
    const before = v.host.text("Talk/draft.md");
    v.clock.t += 1000;
    v.host.put("Talk/draft.md", before.replace("Hello", "Bye"));
    await reconcile(v.z);
    expect(v.host.text("Talk/draft.md")).toBe(before);
    const q = v.host.list().find((f) => f.path.includes("changed"));
    expect(v.host.text(q?.path ?? "")).toContain("Bye");
    expect(v.z.conflicts().some((c) => c.kind === "quarantine")).toBe(true);
    const n = v.host.files.size;
    await reconcile(v.z);
    expect(v.host.files.size).toBe(n);
  });
  it("凍結したフォルダに後から入ったファイルを知らせ、消えたファイルを戻せる", async () => {
    const v = await frozen(7);
    v.host.put("Talk/new.md", "new");
    v.clock.t += 10_000;
    await reconcile(v.z);
    const c = v.z.conflicts().find((x) => x.kind === "frozen-added");
    expect(c && (await act(v.z, c, "to-unsorted")).ok).toBe(true);
    expect(v.host.files.has("new.md")).toBe(true);
    const text = v.host.text("Talk/draft.md");
    v.host.files.delete("Talk/draft.md");
    await reconcile(v.z);
    v.clock.t += DAY + 1;
    await reconcile(v.z);
    const g = v.z.conflicts().find((x) => x.kind === "frozen-gone");
    expect(g && (await act(v.z, g, "recover")).ok).toBe(true);
    expect(v.host.text("Talk/draft.md")).toBe(text);
  });
  it("非水和して戻すと、本文はバイト単位で同じ", async () => {
    const v = await frozen(8);
    const o = at(v.z, "Talk").obj as Obj;
    const body = (await v.z.contentOf("Talk/draft.md")).body;
    expect((await dehydrate(v.z, o)).ok).toBe(false); // 30日経っていない
    expect((await dehydrate(v.z, o, true)).ok).toBe(true);
    expect(v.host.text("Talk/draft.md")).toContain("folder-zones-stub");
    expect(v.host.fm("Talk/draft.md")?.[K.links]).toEqual(["[[pic.png]]", "[[ref]]"]);
    await reconcile(v.z);
    expect(v.host.text("Talk/draft.md")).toContain("folder-zones-stub");
    expect((await rehydrate(v.z, v.z.model.get(o.id) as Obj)).ok).toBe(true);
    expect((await v.z.contentOf("Talk/draft.md")).body).toEqual(body);
    await reconcile(v.z);
    expect(v.z.conflicts()).toEqual([]);
  });
  it("壊れたチャンクを定期検査で見つけ、水和済みのファイルから直す", async () => {
    const v = await frozen(9);
    const o = at(v.z, "Talk/draft.md").obj as Obj;
    const m = await v.z.cas.getManifest(o.frozen_hash ?? "");
    const p = v.z.cas.path(m?.body.chunks[0] ?? "");
    await v.io.write(p, new Uint8Array([1, 2, 3]));
    v.clock.t += 100 * DAY;
    await scrub(v.z);
    expect((await v.z.cas.verify(o.frozen_hash ?? "")).state).toBe("ok");
    expect(v.z.conflicts()).toEqual([]);
  });
  it("アーカイブから新しい Project を始めても、元は変わらない", async () => {
    const v = await frozen(10);
    const o = at(v.z, "Talk").obj as Obj;
    const before = v.host.text("Talk/draft.md");
    const r = await forkArchive(v.z, o, gate(v));
    expect(r.ok).toBe(true);
    expect(state(v, "Talk-2")).toBe("PROJECT");
    expect(v.host.text("Talk-2/draft.md")).toContain("Hello");
    expect(v.host.text("Talk-2/data.csv")).toBe("1,2");
    expect(v.host.text("Talk/draft.md")).toBe(before);
    expect(v.z.model.get(o.id)?.state).toBe("ARCHIVE");
  });
  it("凍結の範囲は、配下どうしのリンクを数えない", async () => {
    const v = await vault(new Clock(), new Rng(11));
    v.host.put("P/a.md", "[[b]]");
    v.host.put("P/b.md", "[[a]]");
    await go(v, "P", zone("areas"));
    const s = freezeScope(v.z, at(v.z, "P").obj as Obj);
    expect([s.members.length, s.pins.length]).toEqual([2, 0]);
    expect((await freeze(v.z, at(v.z, "P").obj?.id ?? "")).ok).toBe(true);
  });
});

describe("手動の編集（§5）", () => {
  const edit = async (v: Vault, p: string, fn: (fm: Record<string, unknown>) => void): Promise<void> => {
    v.clock.t += 1000;
    await v.host.editFm(p, fn);
    await reconcile(v.z);
  };
  it("通る編集は操作になり、通らない編集は自分のキーだけが戻る", async () => {
    const v = await vault(new Clock(), new Rng(12));
    v.host.put("a.md", "text");
    await go(v, "a.md", zone("areas"));
    await edit(v, "a.md", (fm) => void (fm[K.state] = "RESOURCE"));
    expect(state(v, "a.md")).toBe("RESOURCE");
    await edit(v, "a.md", (fm) => void ((fm[K.state] = "PROJECT"), (fm.mine = 1)));
    expect(state(v, "a.md")).toBe("RESOURCE");
    expect(v.host.fm("a.md")?.[K.state]).toBe("RESOURCE");
    expect(v.host.fm("a.md")?.mine).toBe(1);
    expect(v.notices).toContain("edit.refused:BLANK_EXIT");
    const day = new Date(v.clock.now() + 5 * DAY);
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    await edit(v, "a.md", (fm) => void ((fm[K.state] = "PROJECT"), (fm[K.exit] = "ok"), (fm[K.lease] = date)));
    expect(state(v, "a.md")).toBe("PROJECT");
    expect(v.host.fm("a.md")?.[K.lease]).toMatch(/T23:59:59[+-]/);
  });
  it("索引が遅れている間に照合が走っても、編集を見落とさない", async () => {
    const v = await vault(new Clock(), new Rng(14));
    v.host.put("a.md", "text");
    await go(v, "a.md", zone("areas"));
    await reconcile(v.z);
    const old = v.host.fm("a.md");
    const real = v.host.fm.bind(v.host);
    v.clock.t += 1000;
    await v.host.editFm("a.md", (fm) => void (fm[K.state] = "RESOURCE"));
    v.host.fm = (p) => (p === "a.md" ? old : real(p));
    await reconcile(v.z);
    expect(state(v, "a.md")).toBe("AREA");
    v.host.fm = real;
    v.z.recheck.add("a.md");
    await reconcile(v.z);
    expect(state(v, "a.md")).toBe("RESOURCE");
  });
  it("起動した直後の編集も、上書きせずに受け取る", async () => {
    const v = await vault(new Clock(), new Rng(15));
    v.host.put("a.md", "text");
    await go(v, "a.md", zone("areas"));
    const id = at(v.z, "a.md").obj?.id ?? "";
    v.z.pendingRemote.set(id, v.clock.now() + v.z.remoteDelay);
    await v.host.editFm("a.md", (fm) => void (fm[K.state] = "RESOURCE"));
    v.clock.t += v.z.remoteDelay + 1000;
    await reconcile(v.z);
    expect(state(v, "a.md")).toBe("RESOURCE");
  });
  it("自分が書いた写しから、操作は生まれない（GetPut）", async () => {
    const v = await vault(new Clock(), new Rng(13));
    v.host.put("a.md", "text");
    v.host.put("b.md", "text2");
    await go(v, "a.md", zone("projects"));
    await go(v, "b.md", zone("areas"));
    const n = v.z.engine.ops.length;
    for (let i = 0; i < 3; i++) {
      v.clock.t += 60_000;
      await reconcile(v.z);
    }
    expect(v.z.engine.ops.length).toBe(n);
  });
  it("壊れた frontmatter や型の違う値から、操作は出ない（§11.2 の 6）", async () => {
    const rng = new Rng(14);
    const junk: unknown[] = [null, 3, true, [], {}, "", "  ", "PROJECT ", "[[", "[[none]]", ["[[x]]", 4], "2026-99-99", "MEMBER", "ARCHIVE", { a: 1 }];
    const v = await vault(new Clock(), rng);
    v.host.put("a.md", "text");
    await go(v, "a.md", zone("areas"));
    const id = at(v.z, "a.md").obj?.id;
    for (let i = 0; i < 200; i++) {
      const key = rng.pick([K.state, K.lease, K.area, K.depends, K.kind, K.discarded]);
      await edit(v, "a.md", (fm) => void (fm[key] = rng.pick(junk)));
      const o = v.z.model.get(id) as Obj;
      expect([o.state, o.discarded_at, o.kind]).toEqual(["AREA", null, "NOTE"]);
      expect(v.z.model.targets(o.id, "DEPENDS_ON")).toEqual([]);
      expect(v.host.fm("a.md")?.[K.state]).toBe("AREA");
    }
    v.host.put("a.md", "---\nfolderzones_id: [broken\n---\ntext");
    await reconcile(v.z);
    expect(v.z.model.get(id)?.state).toBe("AREA");
  });
});

describe("2台での同期", () => {
  it("同じファイルを同時に登録しても、識別子は1つ（§11.5 の 15）", async () => {
    const clock = new Clock();
    const a = await vault(clock, new Rng(15));
    const b = await vault(clock, new Rng(16));
    for (const v of [a, b]) {
      v.host.put("Work/one.md", "1");
      v.host.put("Work/two.md", "2");
      v.host.put("loose.md", "3");
      await go(v, "Work", zone("areas"));
      v.clock.t += 10_000;
      await reconcile(v.z);
    }
    syncFiles(a, b);
    await settle(a, b);
    expect(a.z.engine.digest()).toBe(b.z.engine.digest());
    expect(a.z.model.objs.size).toBe(4);
    expect(a.z.conflicts()).toEqual([]);
  });
  it("移動・分類・凍結が届いても、照合は閉じて操作を出し続けない（§2.5 の収束と閉包）", async () => {
    for (let seed = 20; seed < 26; seed++) {
      const rng = new Rng(seed);
      const clock = new Clock();
      const a = await vault(clock, rng);
      const b = await vault(clock, rng);
      for (const d of ["A", "B", "C"]) for (const n of [1, 2]) a.host.put(`${d}/${d}${n}.md`, `text ${d}${n}`);
      a.host.put("n.md", "n");
      await settle(a, b);
      const bodies = new Set([...a.host.files.keys()].map((p) => a.host.text(p).split("---\n").pop() ?? ""));
      for (let i = 0; i < 24; i++) {
        const v = rng.pick([a, b]);
        v.z.scan();
        const items = v.host.list().flatMap((f) => v.z.item(f) ?? []).filter((x) => x.obj?.discarded_at == null);
        const t: Target = rng.next() < 0.6 ? zone(rng.pick(ZONES)) : { to: "folder", path: rng.pick(["A", "B", "C"]) };
        const it = rng.pick(items);
        if (t.to === "folder" && !v.host.entry(t.path)) continue;
        const p = plan(v.z, it, t);
        if (p.ok) await run(v.z, p, { gate: gate(v), outcome: "DROPPED" });
        v.clock.t += 120_000;
        if (rng.next() < 0.4) await settle(a, b);
      }
      await settle(a, b);
      clock.t += 9 * DAY;
      await settle(a, b);
      await settle(a, b);
      expect(a.z.engine.digest(), `種${seed}`).toBe(b.z.engine.digest());
      expect(checkInvariants(a.z.engine.db)).toEqual([]);
      const n = a.z.engine.ops.length;
      clock.t += 2 * DAY;
      await settle(a, b);
      expect(a.z.engine.ops.length, `種${seed} 閉包`).toBe(n);
      // 利用者の書いた本文は、どこかに残っている
      const all = [...a.host.files.keys(), ...b.host.files.keys()].map((p) => (a.host.files.has(p) ? a.host.text(p) : b.host.text(p))).join("\0");
      for (const t of bodies) expect(all.includes(t), `種${seed} ${t}`).toBe(true);
    }
  });
  it("完全な削除は、他の端末の受領を待ってからファイルを消す", async () => {
    const clock = new Clock();
    const a = await vault(clock, new Rng(30));
    const b = await vault(clock, new Rng(31));
    a.host.put("x.md", "precious");
    await go(a, "x.md", zone("resources"));
    await settle(a, b);
    b.host.put("y.md", "y");
    clock.t += 10_000;
    await settle(a, b);
    await go(a, "x.md", { to: "trash" });
    await settle(a, b);
    const o = trashRoots(b.z)[0] as Obj;
    expect(o.title).toBe("x");
    // B は戻し、A はそれを知らずに完全に削除する
    clock.t += 1000;
    expect((await restore(b.z, o)).ok).toBe(true);
    clock.t += 1000;
    expect((await purge(a.z, a.z.model.get(o.id) as Obj, false)).ok).toBe(true);
    expect(a.host.files.has("x.md")).toBe(true);
    expect(pendingPurges(a.z)).toHaveLength(1);
    await settle(a, b);
    const { runPurges } = await import("../src/service/archive");
    for (let i = 0; i < 3; i++) {
      clock.t += DAY + 1;
      for (const v of [a, b]) await v.z.engine.ackIfDue();
      await settle(a, b);
      await runPurges(a.z);
    }
    expect(pendingPurges(a.z)).toHaveLength(0);
    expect(a.host.text("x.md")).toContain("precious");
    expect(a.z.model.get(o.id)?.purged_at).toBeNull();
  });
  it("非水和は、他の端末の証明があるときだけ自動で行える", async () => {
    const clock = new Clock();
    const a = await vault(clock, new Rng(32));
    const b = await vault(clock, new Rng(33));
    a.host.put("x.md", "long text");
    b.host.put("y.md", "y");
    clock.t += 10_000;
    await settle(a, b);
    await go(a, "x.md", zone("archives"));
    await settle(a, b);
    const id = at(a.z, "x.md").obj?.id ?? "";
    clock.t += 31 * DAY;
    const first = await dehydrate(a.z, a.z.model.get(id) as Obj);
    expect(first.ok ? "" : first.reason.code).toBe("NO_OTHER_COPY");
    await scrub(b.z);
    await settle(a, b);
    expect((await dehydrate(a.z, a.z.model.get(id) as Obj)).ok).toBe(true);
    await settle(a, b);
    expect(b.host.text("x.md")).toContain("folder-zones-stub");
    expect(b.host.text("x.md")).toBe(a.host.text("x.md"));
    expect(a.z.conflicts()).toEqual([]);
  });
  it("同じ識別子の競合コピーには、新しい識別子を振る", async () => {
    const v = await vault(new Clock(), new Rng(34));
    v.host.put("a.md", "one");
    await go(v, "a.md", zone("resources"));
    v.host.put("a 2.md", v.host.text("a.md").replace("\none", "\ntwo"));
    await reconcile(v.z);
    v.clock.t += 11 * 60_000;
    await reconcile(v.z);
    const [x, y] = [at(v.z, "a.md").obj, at(v.z, "a 2.md").obj];
    expect(x?.id).not.toBe(y?.id);
    expect(y?.state).toBe("INBOX");
    expect(v.z.model.targets(y?.id ?? "", "FORKED_FROM")[0]?.id).toBe(x?.id);
  });
  it("外で動かされたノートは、24時間待ってから所属を合わせる", async () => {
    const v = await vault(new Clock(), new Rng(35));
    v.host.put("A/x.md", "x");
    v.host.put("B/y.md", "y");
    await go(v, "A", zone("areas"));
    await go(v, "B", zone("resources"));
    await v.host.rename("A/x.md", "B/x.md");
    await reconcile(v.z);
    expect(placesAgree(v.z)).toEqual(["B/x.md"]);
    v.clock.t += DAY + 1;
    await reconcile(v.z);
    expect(placesAgree(v.z)).toEqual([]);
    // 直前の所属へ戻っているときは、古い写しかもしれないので自動では書き戻さない
    await v.host.rename("B/x.md", "A/x.md");
    await reconcile(v.z);
    v.clock.t += 2 * DAY;
    await reconcile(v.z);
    expect(placesAgree(v.z)).toEqual(["A/x.md"]);
    v.clock.t += 6 * DAY;
    await reconcile(v.z);
    const c = v.z.conflicts().find((x) => x.kind === "place");
    expect(c && (await act(v.z, c, "accept-place")).ok).toBe(true);
    expect(placesAgree(v.z)).toEqual([]);
  });
});

describe("タグ付け", () => {
  it("フォルダは中のノートすべてに付き、付いていたものは変えず、取り消しで元に戻る", async () => {
    const v = await vault(new Clock(), new Rng(41));
    v.host.put("Garden/plan.md", "Soil\n");
    v.host.put("Garden/beds/north.md", "---\ntags: plants, soil\n---\nNorth\n");
    v.host.put("Garden/beds/south.md", "---\ntags: [Spring]\n---\nSouth\n");
    v.host.put("Garden/log.md", "Sown #spring\n");
    v.host.put("Garden/map.png", "x");
    v.host.put("Gardening.md", "Other\n");
    await go(v, "Garden", zone("areas"));
    const before = new Map([...v.host.files.keys()].map((p) => [p, v.host.text(p)]));
    const notes = notesOf(v.z, [at(v.z, "Garden"), at(v.z, "Garden/plan.md")]);
    expect([...notes].sort()).toEqual(["Garden/Garden.md", "Garden/beds/north.md", "Garden/beds/south.md", "Garden/log.md", "Garden/plan.md"]);
    const r = await tagNotes(v.z, notes, "spring");
    expect([r.done, r.failed]).toEqual([3, 0]);
    expect(v.host.fm("Garden/plan.md")?.tags).toEqual(["spring"]);
    expect(v.host.fm("Garden/beds/north.md")?.tags).toEqual(["plants", "soil", "spring"]);
    for (const p of ["Garden/beds/south.md", "Garden/log.md", "Garden/map.png", "Gardening.md"]) expect(v.host.text(p)).toBe(before.get(p));
    expect((await tagNotes(v.z, notes, "spring")).done).toBe(0);
    await v.host.editFm("Garden/plan.md", (fm) => void (fm.tags = ["spring", "later"]));
    expect(await r.undo()).toBe(true);
    expect(v.host.fm("Garden/plan.md")?.tags).toEqual(["later"]);
    expect(v.host.fm("Garden/beds/north.md")?.tags).toBe("plants, soil");
    expect(v.host.fm("Garden/Garden.md")?.tags).toBeUndefined();
  });
  it("読めないノートがあっても残りに付け、凍結したものには付けない", async () => {
    const v = await vault(new Clock(), new Rng(42));
    v.host.put("Box/a.md", "a\n");
    v.host.put("Box/b.md", "b\n");
    v.z.scan();
    const edit = v.host.editFm.bind(v.host);
    v.host.editFm = async (p, fn) => (p === "Box/a.md" ? Promise.reject(new Error("bad YAML")) : edit(p, fn));
    const r = await tagNotes(v.z, notesOf(v.z, [at(v.z, "Box")]), "spring");
    expect([r.done, r.failed]).toEqual([1, 1]);
    v.host.editFm = edit;
    await go(v, "Box", zone("areas"));
    await go(v, "Box", zone("archives"));
    expect(notesOf(v.z, [at(v.z, "Box")])).toEqual([]);
  });
});

describe("作成", () => {
  it("題名の文字を置き換え、大文字小文字を同一視して連番を付ける", async () => {
    const v = await vault(new Clock(), new Rng(40));
    v.host.put("a-b.md", "x");
    v.z.scan();
    const r = await create(v.z, { title: "A/B", zone: "resources", tags: ["t"] });
    expect(r.ok && r.path).toBe("A-B-2.md");
    expect(v.host.fm("A-B-2.md")).toMatchObject({ [K.title]: "A/B", aliases: ["A/B"], tags: ["t"] });
    expect((await create(v.z, { title: " \u3000", zone: "areas" })).ok).toBe(false);
  });
});
