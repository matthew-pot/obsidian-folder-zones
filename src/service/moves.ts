// 画面の操作と発行する操作の対応（§13.7）。受け付けるかの判定も、実行も、同じ下書きから作る
import type { Draft } from "../core/engine";
import { fileTitle, isNote } from "../core/files";
import { basename, dirname, extname, isInside, join, stem } from "../core/paths";
import type { Rejection } from "../core/reducer";
import { DAY, STATE_ZONE, ZONE_STATE, type Obj, type OpenState, type ProjectAttrs, type State, type Zone } from "../core/types";
import { uuid7, randomBytes, isBlank } from "../core/util";
import { splitNote, tagsOf } from "../core/note";
import { freeze, unfreeze } from "./archive";
import { settlePlaces } from "./reconcile";
import { dropPurged, markTrashed, unmarkTrashed } from "./subfolders";
import { BAD_YAML, type Item, type Zones } from "./zones";

export type Target =
  | { to: "zone"; zone: Zone }
  /** フォルダのパス、またはばらのノートの Project・Area */
  | { to: "folder"; path: string }
  | { to: "note"; id: string }
  | { to: "tag"; tag: string | null; from: string | null }
  | { to: "area"; area: string | null }
  | { to: "trash" };
export type Mode = "move" | "copy";
export interface GateInput extends ProjectAttrs { area?: string | null }
export type Reason = { code: string; args?: Record<string, string | number> };
export interface Plan {
  item: Item;
  target: Target;
  ok: boolean;
  reason?: Reason;
  /** 何が起きるか */
  verb: "zone" | "folder" | "reference" | "duplicate" | "govern" | "tag" | "freeze" | "unfreeze" | "trash" | "unlink" | "delete";
  gate?: boolean;
  freeze?: boolean;
  /** ファイルが動く先 */
  file?: string;
  /** 使われなくなる属性がある・独自の分類を失う */
  loses?: "attrs" | "zone" | null;
}
export type Outcome = { ok: true; undo?: () => Promise<boolean> } | { ok: false; reason: Reason };

const no = (item: Item, target: Target, code: string, args?: Record<string, string | number>): Plan => ({ item, target, ok: false, verb: "zone", reason: { code, args } });
export const reasonOf = (r: Rejection): Reason => ({ code: r.reason });
/** 捨てるとゴミ箱に残るもの。フォルダの中の登録していないファイルだけは、Obsidian の設定に従って消える */
export const staysInTrash = (it: Item): boolean => it.md || it.folder || it.root || !!it.obj;
const frozenInside = (it: Item): boolean => !it.root && it.state === "ARCHIVE";

/** 登録を含めた検査用の下書き。実際の登録は本文を読むので、ここでは仮の識別子を使う */
function trial(z: Zones, it: Item): { id: string; drafts: Draft[] } {
  if (it.obj) return { id: it.obj.id, drafts: [] };
  const id = uuid7(z.host.now(), randomBytes(16));
  return { id, drafts: [{ type: "CREATE", obj: id, args: { kind: it.folder ? "FOLDER" : "NOTE", state: "INBOX", title: it.name || "x", path: it.path } }] };
}
const sample = (z: Zones): ProjectAttrs => ({ lease_until: z.host.now() + DAY, exit_criteria: "x" });

/** 受け付けられるか、何が起きるかを決める。何も変えない */
export function plan(z: Zones, it: Item, target: Target, mode: Mode = "move"): Plan {
  if (z.engine.blocked) return no(it, target, "NEEDS_UPDATE");
  if (z.settings.paused) return no(it, target, "PAUSED");
  if (it.missing && target.to !== "trash") return no(it, target, "MISSING_FILE");
  if (it.ref) return target.to === "trash" ? { item: it, target, ok: true, verb: "unlink" } : no(it, target, "IS_REFERENCE");
  if (frozenInside(it)) return no(it, target, "INSIDE_FROZEN");
  switch (target.to) {
    case "zone": return mode === "copy" ? planCopy(z, it, target) : planZone(z, it, target);
    case "folder":
    case "note": return planInto(z, it, target, mode);
    case "tag": return planTag(z, it, target, mode);
    case "area": return planArea(z, it, target);
    case "trash": return mode === "copy" ? no(it, target, "COPY_TO_TRASH") : planTrash(z, it, target);
  }
}
function withCheck(z: Zones, p: Plan, drafts: Draft[]): Plan {
  if (!drafts.length) return p;
  const r = z.check(drafts);
  return r ? { ...p, ok: false, reason: reasonOf(r) } : p;
}
function planZone(z: Zones, it: Item, target: Extract<Target, { to: "zone" }>): Plan {
  const to = ZONE_STATE[target.zone];
  const base: Plan = { item: it, target, ok: true, verb: "zone", gate: to === "PROJECT" };
  const o = it.obj;
  if (!it.root) {
    if (to === "ARCHIVE") return no(it, target, "MEMBER_TO_ARCHIVE");
    const file = z.freshFor(z.looseDir(), it.path, it.folder);
    // 登録していないファイルは、外へ出すだけで Unsorted に並ぶ
    if (!it.md && !it.folder && !it.obj && target.zone === "unsorted") return { ...base, verb: "folder", file };
    const out: Plan = { ...base, file };
    if (it.obj) return withCheck(z, out, [{ type: "PLACE", obj: it.obj.id, args: { to: null, state: to, ...sample(z) } }]);
    return out;
  }
  if (it.state === to && (o || to === "INBOX")) return no(it, target, "ALREADY_THERE");
  const t = trial(z, it);
  if (o?.state === "ARCHIVE") {
    const p: Plan = { ...base, verb: "unfreeze" };
    return withCheck(z, p, [...(o.stub ? [{ type: "REHYDRATE", obj: o.id, args: {} } as Draft] : []), { type: "UNFREEZE", obj: o.id, args: { to: to as OpenState, ...sample(z) } }]);
  }
  if (to === "ARCHIVE") {
    const p: Plan = { ...base, verb: "freeze", freeze: true, gate: false };
    const members = Object.fromEntries(z.model.members(t.id).map((m) => [m.id, FAKE]));
    const from = it.state === "INBOX" ? ([{ type: "TRANSITION", obj: t.id, args: { to: "RESOURCE" } }] as Draft[]) : [];
    return withCheck(z, p, [...t.drafts, ...from, { type: "FREEZE", obj: t.id, args: { frozen_hash: FAKE, members, pins: [], ...(it.state === "PROJECT" ? { outcome: "DONE" } : {}) } }]);
  }
  return withCheck(z, base, [...t.drafts, ...(to === "INBOX" && !o ? [] : [{ type: "TRANSITION", obj: t.id, args: { to, ...sample(z) } } as Draft])]);
}
const FAKE = "b3:" + "0".repeat(64);

/** 落とし先のフォルダの、最上位フォルダの状態 */
function destination(z: Zones, path: string): { obj: Obj | null; top: string; state: State } | null {
  const at = z.scope(path, true);
  if (at.at !== "top") return null;
  const obj = z.folderObj(at.top);
  return { obj, top: at.top, state: obj && obj.state !== "MEMBER" ? obj.state : "INBOX" };
}
function planInto(z: Zones, it: Item, target: Extract<Target, { to: "folder" | "note" }>, mode: Mode): Plan {
  const destObj = target.to === "note" ? (z.model.get(target.id) ?? null) : isTop(z, target.path) ? z.folderObj(target.path) : null;
  const dest = target.to === "folder" ? destination(z, target.path) : null;
  if (target.to === "folder" && !dest) return no(it, target, "BAD_PLACE");
  if ((dest?.state ?? destObj?.state) === "ARCHIVE") return no(it, target, "FROZEN_FOLDER");
  if ((dest?.obj ?? destObj)?.discarded_at != null) return no(it, target, "DISCARDED");
  if (it.obj?.state === "ARCHIVE") return no(it, target, mode === "copy" ? "ARCHIVE_COPY" : "ARCHIVE_TO_FOLDER");
  const owner = destObj && (destObj.state === "PROJECT" || destObj.state === "AREA") ? destObj : null;
  if (mode === "copy" && it.obj && owner && it.state === "RESOURCE") {
    return withCheck(z, { item: it, target, ok: true, verb: "reference" }, [{ type: "LINK_ADD", obj: owner.id, args: { dst: it.obj.id, rel: "DEPENDS_ON" } }]);
  }
  if (mode === "move" && it.root && it.obj?.state === "PROJECT" && destObj?.state === "AREA") {
    const old = z.model.area(it.obj.id);
    if (old?.id === destObj.id) return no(it, target, "ALREADY_THERE");
    return withCheck(z, { item: it, target, ok: true, verb: "govern" }, governDrafts(z, it.obj, destObj.id));
  }
  if (target.to === "note") return no(it, target, "NOT_A_FOLDER");
  if (it.folder && isInside(target.path, it.path)) return no(it, target, "INTO_ITSELF");
  if (mode === "copy") return it.obj?.discarded_at != null ? no(it, target, "DISCARDED") : { item: it, target, ok: true, verb: "duplicate" };
  if (dirname(it.path) === target.path) return no(it, target, "ALREADY_THERE");
  const file = z.freshFor(target.path, it.path, it.folder);
  const loses = it.root && it.folder && it.obj ? "zone" : it.root && (it.state === "PROJECT" || it.state === "AREA") ? "attrs" : null;
  const p: Plan = { item: it, target, ok: true, verb: "folder", file, loses };
  if (!it.obj || (!it.root && it.top === dest?.top)) return p;
  if (!dest?.obj) {
    // 未登録のフォルダへ入れるときは、所属を記録するために先に登録する（§2.5）
    const folder = uuid7(z.host.now(), randomBytes(16));
    return withCheck(z, p, [{ type: "CREATE", obj: folder, args: { kind: "FOLDER", state: "INBOX", title: "x", path: "x" } }, { type: "PLACE", obj: it.obj.id, args: { to: folder } }]);
  }
  return withCheck(z, p, [{ type: "PLACE", obj: it.obj.id, args: { to: dest.obj.id } }]);
}
const isTop = (z: Zones, folder: string): boolean => {
  const at = z.scope(folder, true);
  return at.at === "top" && at.sub === "";
};
function planCopy(z: Zones, it: Item, target: Extract<Target, { to: "zone" }>): Plan {
  if (it.obj?.discarded_at != null) return no(it, target, "DISCARDED");
  if (target.zone === "archives") return no(it, target, "ARCHIVE_COPY");
  if (it.obj?.state === "ARCHIVE") return no(it, target, "ARCHIVE_COPY");
  return { item: it, target, ok: true, verb: "duplicate", gate: target.zone === "projects" };
}
function planTag(z: Zones, it: Item, target: Extract<Target, { to: "tag" }>, mode: Mode): Plan {
  if (!target.tag) return no(it, target, "NO_TAG_GROUP");
  if (it.state === "ARCHIVE") return no(it, target, "FROZEN");
  if (!it.md && !(it.folder && it.obj)) return no(it, target, "NOT_AN_OBJECT");
  if (z.tags(it).includes(target.tag) && (mode === "copy" || target.from === target.tag || !target.from)) return no(it, target, "ALREADY_THERE");
  return { item: it, target, ok: true, verb: "tag" };
}
function planArea(z: Zones, it: Item, target: Extract<Target, { to: "area" }>): Plan {
  if (!it.root || it.obj?.state !== "PROJECT") return no(it, target, "NOT_A_PROJECT");
  if ((z.model.area(it.obj.id)?.id ?? null) === target.area) return no(it, target, "ALREADY_THERE");
  return withCheck(z, { item: it, target, ok: true, verb: "govern" }, governDrafts(z, it.obj, target.area));
}
function governDrafts(z: Zones, o: Obj, area: string | null): Draft[] {
  const old = z.model.area(o.id);
  return [
    ...(old ? [{ type: "LINK_REMOVE", obj: o.id, args: { dst: old.id, rel: "GOVERNED_BY" } } as Draft] : []),
    ...(area ? [{ type: "LINK_ADD", obj: o.id, args: { dst: area, rel: "GOVERNED_BY" } } as Draft] : []),
  ];
}
function planTrash(z: Zones, it: Item, target: Target): Plan {
  const p: Plan = { item: it, target, ok: true, verb: "trash" };
  if (!staysInTrash(it)) return { ...p, verb: "delete" };
  if (it.folder && !it.root) {
    const notes = subNotes(z, it.path);
    if (!notes.length) return { ...p, verb: "delete" };
    return withCheck(z, p, notes.flatMap((o) => (o.discarded_at === null ? [{ type: "DISCARD", obj: o.id, args: {} }] : [])));
  }
  const t = trial(z, it);
  return withCheck(z, p, [...t.drafts, { type: "DISCARD", obj: t.id, args: {} }]);
}
const subNotes = (z: Zones, folder: string): Obj[] => z.filesUnder(folder).flatMap((f) => z.objAt(f.path) ?? []);

// ---- 実行 ----
export interface RunInput { gate?: GateInput; outcome?: "DONE" | "DROPPED" }

/** plan の後、必要な入力がそろってから呼ぶ */
export async function run(z: Zones, p: Plan, input: RunInput = {}): Promise<Outcome> {
  if (!p.ok) return { ok: false, reason: p.reason ?? { code: "INVALID" } };
  const it = p.item;
  if (it.md && !it.obj && ["zone", "freeze", "trash"].includes(p.verb) && !(await z.readable(it.path))) return bad(BAD_YAML);
  switch (p.verb) {
    case "zone": return toZone(z, it, p, input);
    case "folder": return p.target.to === "folder" ? intoFolder(z, it, p.target.path, p.file ?? "") : moveFile(z, it.path, p.file ?? "");
    case "reference": return link(z, ownerOf(z, p.target), it.obj?.id ?? "", "DEPENDS_ON", true);
    case "govern": return govern(z, it.obj as Obj, p.target.to === "area" ? p.target.area : ownerOf(z, p.target));
    case "unlink": return it.ref ? link(z, it.ref.from, it.obj?.id ?? "", it.ref.rel, false, it.ref.rel === "GOVERNED_BY") : bad("INVALID");
    case "tag": return p.target.to === "tag" ? retag(z, it, p.target.tag ?? "", p.target.from) : bad("INVALID");
    case "trash": return discard(z, it);
    case "delete": {
      await z.host.trash(it.path);
      z.scan();
      if (it.folder) dropPurged(z, [it.path]);
      z.emit();
      return { ok: true };
    }
    case "duplicate": return duplicate(z, it, p.target, input.gate);
    case "freeze": {
      const drafts = await ensure(z, it);
      if (!drafts.ok) return drafts;
      return freeze(z, drafts.id, input.outcome);
    }
    case "unfreeze": return unfreeze(z, it.obj as Obj, p.target.to === "zone" ? (ZONE_STATE[p.target.zone] as OpenState) : "INBOX", input.gate);
  }
}
const bad = (code: string): Outcome => ({ ok: false, reason: { code } });
const ownerOf = (z: Zones, t: Target): string => (t.to === "note" ? t.id : t.to === "folder" ? (z.folderObj(t.path)?.id ?? "") : "");
async function submit(z: Zones, drafts: Draft[]): Promise<{ ok: true; ids: string[] } | { ok: false; reason: Reason }> {
  const r = await z.issue(drafts);
  return r.ok ? { ok: true, ids: r.ops.map((o) => o.id) } : { ok: false, reason: reasonOf(r.rejection) };
}
/** まだ登録していないものを登録する */
export async function ensure(z: Zones, it: Item): Promise<{ ok: true; id: string } | { ok: false; reason: Reason }> {
  if (it.obj) return { ok: true, id: it.obj.id };
  let container: string | null = null;
  if (!it.root && it.top) container = z.folderObj(it.top)?.id ?? (await adopt(z, it.top));
  if (!it.folder && !(await z.readable(it.path))) return bad(BAD_YAML) as { ok: false; reason: Reason };
  const reg = it.folder ? await z.registerFolder(it.path) : await z.registerNote(it.path, container);
  const r = await submit(z, reg.drafts);
  return r.ok ? { ok: true, id: reg.id } : r;
}
/** 未登録の最上位フォルダを、INBOX のフォルダとして登録する */
async function adopt(z: Zones, top: string): Promise<string> {
  const reg = await z.registerFolder(top);
  const r = await z.issue(reg.drafts);
  if (!r.ok) throw new Error(r.rejection.reason);
  return reg.id;
}
const attrsOf = (o: Obj): ProjectAttrs => ({ lease_until: o.lease_until, exit_criteria: o.exit_criteria, next_step: o.next_step });
const gateAttrs = (g?: GateInput): ProjectAttrs => (g ? { lease_until: g.lease_until, exit_criteria: g.exit_criteria, ...(isBlank(g.next_step) ? {} : { next_step: g.next_step }) } : {});

async function toZone(z: Zones, it: Item, p: Plan, input: RunInput): Promise<Outcome> {
  const to = p.target.to === "zone" ? (ZONE_STATE[p.target.zone] as OpenState) : "INBOX";
  const attrs = to === "PROJECT" ? gateAttrs(input.gate) : {};
  const area = to === "PROJECT" ? (input.gate?.area ?? null) : null;
  if (!it.root) return p.file ? cutOut(z, it, p.file, to, attrs, area) : bad("INVALID");
  const reg = await ensure(z, it);
  if (!reg.ok) return reg;
  const before = z.model.get(reg.id) as Obj;
  if (before.state === to) return { ok: true };
  const r = await submit(z, [
    { type: "TRANSITION", obj: reg.id, args: { to, ...attrs } },
    ...(area ? [{ type: "LINK_ADD", obj: reg.id, args: { dst: area, rel: "GOVERNED_BY" } } as Draft] : []),
  ]);
  if (!r.ok) return r;
  return {
    ok: true,
    undo: async () => (await submit(z, [
      ...(area ? [{ type: "LINK_REMOVE", obj: reg.id, args: { dst: area, rel: "GOVERNED_BY" } } as Draft] : []),
      { type: "TRANSITION", obj: reg.id, args: { to: before.state as OpenState, ...attrsOf(before), undo_of: r.ids[0] } },
    ])).ok,
  };
}
/** フォルダの中のものを外へ出して、独自に分類する（§13.7 の切り出し） */
async function cutOut(z: Zones, it: Item, file: string, state: OpenState, attrs: ProjectAttrs, area: string | null): Promise<Outcome> {
  const from = it.path;
  const before = it.obj;
  await z.move(from, file);
  const drafts: Draft[] = [];
  let id: string;
  if (it.folder) {
    const own = z.folderObj(file);
    if (own) {
      id = own.id;
      drafts.push({ type: "PLACE", obj: id, args: { to: null, state, ...attrs } }, ...(await z.registerContents(file, id, z.path(id) ?? "")));
    } else {
      const reg = await z.registerFolder(file, state, attrs);
      id = reg.id;
      drafts.push(...reg.drafts);
    }
  } else if (before) {
    id = before.id;
    drafts.push({ type: "PLACE", obj: id, args: { to: null, state, ...attrs } });
  } else {
    const reg = await z.registerNote(file, null);
    id = reg.id;
    drafts.push(...reg.drafts, ...(state === "INBOX" ? [] : [{ type: "TRANSITION", obj: id, args: { to: state, ...attrs } } as Draft]));
  }
  if (area) drafts.push({ type: "LINK_ADD", obj: id, args: { dst: area, rel: "GOVERNED_BY" } });
  const r = await submit(z, drafts);
  if (!r.ok) {
    await z.move(file, from);
    return r;
  }
  return {
    ok: true,
    undo: async () => {
      if (z.host.entry(from)) return false;
      await z.move(file, from);
      // 切り出しで作ったフォルダも、親の配下として残す。捨てると、戻したフォルダが中身ごとゴミ箱の扱いになる
      const inner = it.folder ? z.model.members(id).map((m) => m.id) : [];
      return settlePlaces(z, [...inner, id], r.ids[0]);
    },
  };
}
async function moveFile(z: Zones, from: string, to: string): Promise<Outcome> {
  await z.move(from, to);
  z.emit();
  return {
    ok: true,
    undo: async () => {
      if (z.host.entry(from) || !z.host.entry(to)) return false;
      await z.move(to, from);
      z.emit();
      return true;
    },
  };
}
async function intoFolder(z: Zones, it: Item, dest: string, file: string): Promise<Outcome> {
  const at = z.scope(dest, true);
  if (at.at !== "top") return bad("BAD_PLACE");
  const sameTop = !it.root && it.top === at.top;
  if (sameTop || (!it.obj && !(it.folder && subNotes(z, it.path).length) && !z.folderObj(at.top))) return moveFile(z, it.path, file);
  let destId = z.folderObj(at.top)?.id ?? null;
  const inner = it.folder ? subNotes(z, it.path) : [];
  if (!destId && (it.obj || inner.length)) destId = await adopt(z, at.top);
  const before = it.obj;
  await z.move(it.path, file);
  const drafts: Draft[] = [];
  if (destId) {
    if (before) drafts.push({ type: "PLACE", obj: before.id, args: { to: destId } });
    else if (it.md && (await z.readable(file))) drafts.push(...(await z.registerNote(file, destId)).drafts);
    // 最上位フォルダの配下は、フォルダの PLACE で一緒に移る
    const carried = new Set(before?.kind === "FOLDER" && it.root ? z.model.members(before.id, true).map((m) => m.id) : []);
    if (it.folder) drafts.push(...(await z.registerContents(file, destId, before ? (z.path(before.id) ?? "") : "")).filter((d) => !carried.has(d.obj ?? "") && d.obj !== before?.id));
  }
  const r = drafts.length ? await submit(z, drafts) : { ok: true as const, ids: [] };
  if (!r.ok) {
    await z.move(file, it.path);
    return r;
  }
  z.emit();
  return {
    ok: true,
    undo: async () => {
      if (z.host.entry(it.path)) return false;
      await z.move(file, it.path);
      const back: Draft[] = [];
      if (before && it.root) {
        back.push({ type: "PLACE", obj: before.id, args: { to: null, state: before.state as OpenState, ...attrsOf(before), undo_of: r.ids[0] } });
        if (it.folder) back.push(...(await z.registerContents(it.path, before.id, z.path(before.id) ?? "")));
        return (await submit(z, back)).ok;
      }
      return settlePlaces(z, drafts.flatMap((d) => d.obj ?? []), r.ids[0]);
    },
  };
}
/** 関係を足す・外す */
export async function link(z: Zones, src: string, dst: string, rel: "DEPENDS_ON" | "GOVERNED_BY", add: boolean, reversed = false): Promise<Outcome> {
  const [a, b] = reversed ? [dst, src] : [src, dst];
  const make = (on: boolean): Draft => ({ type: on ? "LINK_ADD" : "LINK_REMOVE", obj: a, args: { dst: b, rel } });
  const r = await submit(z, [make(add)]);
  return r.ok ? { ok: true, undo: async () => (await submit(z, [make(!add)])).ok } : r;
}
async function govern(z: Zones, o: Obj, area: string | null): Promise<Outcome> {
  const old = z.model.area(o.id)?.id ?? null;
  const r = await submit(z, governDrafts(z, o, area));
  return r.ok ? { ok: true, undo: async () => (await submit(z, governDrafts(z, o, old))).ok } : r;
}
export { govern as setArea };

// ---- 廃棄 ----
async function discard(z: Zones, it: Item): Promise<Outcome> {
  const targets: string[] = [];
  if (it.folder && !it.root) targets.push(...subNotes(z, it.path).filter((o) => o.discarded_at === null).map((o) => o.id));
  else {
    const reg = await ensure(z, it);
    if (!reg.ok) return reg;
    targets.push(reg.id);
  }
  const unmark = it.folder && !it.root ? markTrashed(z, it.path) : () => undefined;
  const r = await submit(z, targets.map((obj) => ({ type: "DISCARD", obj, args: {} })));
  if (r.ok) return { ok: true, undo: async () => {
    const back = (await submit(z, targets.map((obj) => ({ type: "RESTORE", obj, args: {} })))).ok;
    if (back) unmark();
    return back;
  } };
  unmark();
  return r;
}
/** 参照している側の関係を外してから捨てる（§13.9） */
export async function discardAnyway(z: Zones, it: Item): Promise<Outcome> {
  const o = it.obj;
  if (!o) return discard(z, it);
  const cut = detachDrafts(z, o);
  const r = await submit(z, [...cut, { type: "DISCARD", obj: o.id, args: {} }]);
  return r.ok ? { ok: true, undo: async () => (await submit(z, [{ type: "RESTORE", obj: o.id, args: {} }, ...reattach(cut)])).ok } : r;
}
/** 捨てる・戻すのを妨げている関係 */
export function blockers(z: Zones, o: Obj): Obj[] {
  const range = o.kind === "FOLDER" ? [o, ...z.model.members(o.id)] : [o];
  const inside = new Set(range.map((x) => x.id));
  const users = range.flatMap((x) => z.model.users(x.id)).filter((u) => !inside.has(u.id));
  return [...new Map([...users, ...z.model.projectsOf(o.id)].map((x) => [x.id, x])).values()];
}
export function detachDrafts(z: Zones, o: Obj): Draft[] {
  const range = o.kind === "FOLDER" ? [o, ...z.model.members(o.id)] : [o];
  const inside = new Set(range.map((x) => x.id));
  return [
    ...range.flatMap((x) => z.model.users(x.id).filter((u) => !inside.has(u.id)).map((u): Draft => ({ type: "LINK_REMOVE", obj: u.id, args: { dst: x.id, rel: "DEPENDS_ON" } }))),
    ...z.model.projectsOf(o.id).map((u): Draft => ({ type: "LINK_REMOVE", obj: u.id, args: { dst: o.id, rel: "GOVERNED_BY" } })),
  ];
}
/** detachDrafts で外した関係を、元に戻す操作 */
const reattach = (cut: Draft[]): Draft[] => cut.flatMap((d) => (d.type === "LINK_REMOVE" ? [{ type: "LINK_ADD" as const, obj: d.obj, args: d.args }] : []));
/** 関係を外してから未分類に戻す */
export async function unsortAnyway(z: Zones, o: Obj): Promise<Outcome> {
  const cut = detachDrafts(z, o);
  const r = await submit(z, [...cut, { type: "TRANSITION", obj: o.id, args: { to: "INBOX" } }]);
  return r.ok ? { ok: true, undo: async () => (await submit(z, [{ type: "TRANSITION", obj: o.id, args: { to: o.state as OpenState, ...attrsOf(o), undo_of: r.ids[r.ids.length - 1] } }, ...reattach(cut)])).ok } : r;
}
export async function restore(z: Zones, o: Obj): Promise<Outcome> {
  const r = await submit(z, [{ type: "RESTORE", obj: o.id, args: {} }]);
  if (!r.ok) return r;
  // 戻す先のフォルダが凍結中か廃棄中なら、所属を外れて INBOX になっている。ファイルも外へ出す
  const now = z.model.get(o.id);
  const path = now ? z.place(now) : null;
  const mark = path === null ? () => undefined : unmarkTrashed(z, path);
  if (now?.state === "INBOX" && o.state === "MEMBER" && path && z.scope(path, now.kind === "FOLDER").at === "top") {
    await z.move(path, z.freshFor(z.looseDir(), path, now.kind === "FOLDER"));
  }
  return { ok: true, undo: async () => {
    const back = (await submit(z, [{ type: "DISCARD", obj: o.id, args: {} }])).ok;
    if (back) mark();
    return back;
  } };
}
/** ゴミ箱に並べる起点 */
export function trashRoots(z: Zones): Obj[] {
  const by = new Map<string, Obj[]>();
  for (const o of z.model.objs.values()) if (o.discarded_op && !finished(z, o)) by.set(o.discarded_op, [...(by.get(o.discarded_op) ?? []), o]);
  const out: Obj[] = [];
  for (const l of by.values()) {
    const root = l.length === 1 ? l[0] : (l.find((o) => o.kind === "FOLDER" && l.some((m) => m.container === o.id)) ?? l.find((o) => o.state !== "MEMBER" && o.archived_from !== "MEMBER"));
    if (root) out.push(root);
  }
  return out.sort((a, b) => (b.discarded_at ?? 0) - (a.discarded_at ?? 0));
}
const finished = (z: Zones, o: Obj): boolean => o.purged_at !== null && !z.path(o.id);

// ---- 作成・複製・名前・タグ ----
export interface NewNote { title: string; zone?: Zone; folder?: string; asFolder?: boolean; attrs?: GateInput; tags?: string[]; body?: string }
export async function create(z: Zones, n: NewNote): Promise<{ ok: true; id: string; path: string; undo: () => Promise<boolean> } | { ok: false; reason: Reason }> {
  if (isBlank(n.title)) return { ok: false, reason: { code: "BLANK_TITLE" } };
  const state = n.zone ? (ZONE_STATE[n.zone] as OpenState) : "INBOX";
  const id = uuid7(z.host.now(), (z.env.random ?? randomBytes)(16));
  const dir = n.folder ?? z.looseDir();
  const attrs = state === "PROJECT" ? gateAttrs(n.attrs) : {};
  const container = n.folder ? (z.folderObj(topOf(z, n.folder))?.id ?? null) : null;
  if (n.folder && n.asFolder) {
    const p = z.freshPath(dir, n.title, "");
    await z.host.mkdir(p);
    z.scan();
    z.emit();
    return { ok: true, id: "", path: p, undo: async () => {
      // 後から入れたものを、一緒に捨てない
      if (!z.host.entry(p) || z.host.list().some((f) => f.path !== p && isInside(f.path, p))) return false;
      await z.host.trash(p);
      z.scan();
      z.emit();
      return true;
    } };
  }
  const drafts: Draft[] = [{ type: "CREATE", obj: id, args: { kind: n.asFolder ? "FOLDER" : "NOTE", state, title: n.title, path: dir, ...attrs, ...(container ? { container } : {}) } }];
  if (state === "PROJECT" && n.attrs?.area) drafts.push({ type: "LINK_ADD", obj: id, args: { dst: n.attrs.area, rel: "GOVERNED_BY" } });
  const r0 = z.check(drafts);
  if (r0) return { ok: false, reason: reasonOf(r0) };
  // 識別子を書いたファイルを先に作る。操作の確定前に落ちても、次の照合が登録し直す
  const name = z.settings.naming === "uuid" && !n.asFolder ? id : n.title;
  let path = z.freshPath(dir, name, n.asFolder ? "" : "md");
  const place = path;
  if (n.asFolder) path = join(path, `${basename(path)}.md`);
  const fm = n.tags?.length ? `---\n${z.host.stringifyYaml({ tags: n.tags })}---\n` : "";
  await z.host.write(path, new TextEncoder().encode(fm + (n.body ?? "")));
  z.scan();
  z.locate(id, path);
  const first = drafts[0];
  if (first?.type === "CREATE") first.args.path = place;
  // 未登録のフォルダの中のノートは、フォルダが分類されるまで登録しない
  if (n.folder && !container) {
    z.forget(id);
    z.emit();
    return { ok: true, id: "", path, undo: async () => (await z.host.trash(path), z.scan(), z.emit(), true) };
  }
  const r = await submit(z, drafts);
  if (!r.ok) {
    await z.host.trash(place);
    z.scan();
    return r;
  }
  return { ok: true, id, path, undo: async () => {
    // 後から入れたものを、一緒に捨てない
    const o = n.asFolder ? z.model.get(id) : undefined;
    const root = o && z.place(o);
    if (o && root && z.host.list().some((f) => f.path !== z.path(id) && f.path !== root && isInside(f.path, root))) return false;
    return (await submit(z, [{ type: "DISCARD", obj: id, args: {} }])).ok;
  } };
}
const topOf = (z: Zones, folder: string): string => {
  const at = z.scope(folder, true);
  return at.at === "top" ? at.top : folder;
};
async function duplicate(z: Zones, it: Item, target: Target, gate?: GateInput): Promise<Outcome> {
  const zone = target.to === "zone" ? target.zone : null;
  const dir = target.to === "folder" ? target.path : z.looseDir();
  const to = z.freshFor(dir, it.path, it.folder);
  const files = it.folder ? z.filesUnder(it.path).map((f) => f.path) : [it.path];
  if (it.folder) await z.host.mkdir(to);
  const origins = new Map<string, Obj>();
  // プロパティを読めないものは、登録せずに写すだけにする
  const plain = new Set<string>();
  for (const f of files) {
    const dest = it.folder ? to + f.slice(it.path.length) : to;
    const data = await z.host.read(f);
    const src = z.objAt(f);
    if (src?.discarded_at) continue;
    if (extname(f) === "md") {
      const { fm, body, broken } = await z.contentOf(f);
      if (broken) plain.add(dest);
      if (src) origins.set(dest, src);
      await z.host.write(dest, joinNote(z, fm, body));
    } else await z.host.write(dest, data);
  }
  z.scan();
  const undoFile = async (): Promise<boolean> => (await z.host.trash(to), z.scan(), z.emit(), true);
  const file = !it.md && !it.folder;
  if ((file && (zone === null || zone === "unsorted")) || plain.has(to)) return z.emit(), { ok: true, undo: undoFile };
  const state = zone ? (ZONE_STATE[zone] as OpenState) : "INBOX";
  const at = z.scope(to, it.folder);
  const topDest = at.at === "top" && (at.sub !== "" || !it.folder) ? z.folderObj(at.top) : null;
  if (at.at === "top" && at.sub !== "" && !topDest) return z.emit(), { ok: true, undo: undoFile };
  const attrs = state === "PROJECT" ? gateAttrs(gate) : {};
  const drafts: Draft[] = [];
  let root = "";
  const fresh = (): string => uuid7(z.host.now(), (z.env.random ?? randomBytes)(16));
  const make = (path: string, kind: "NOTE" | "FOLDER", container: string | null, title: string): string => {
    const id = fresh();
    z.locate(id, path);
    drafts.push({ type: "CREATE", obj: id, args: { kind, state: container ? "INBOX" : state, title, path, ...(container ? { container } : attrs) } });
    return id;
  };
  if (it.folder && !topDest) {
    const srcNote = it.obj ? z.path(it.obj.id) : null;
    const note = srcNote ? to + srcNote.slice(it.path.length) : join(to, `${basename(to)}.md`);
    if (!z.host.entry(note)) await z.host.write(note, new Uint8Array(0));
    root = make(note, "FOLDER", null, it.name);
    if (it.obj) drafts.push({ type: "LINK_ADD", obj: root, args: { dst: it.obj.id, rel: "FORKED_FROM" } });
    z.scan();
    z.locate(root, note);
  }
  if (file) root = make(to, "NOTE", null, fileTitle(to));
  const container = topDest?.id ?? (it.folder ? root : null);
  for (const f of files) {
    const dest = it.folder ? to + f.slice(it.path.length) : to;
    if (extname(dest) !== "md" || plain.has(dest) || dest === z.path(root) || !z.host.entry(dest)) continue;
    const src = origins.get(dest);
    const id = make(dest, "NOTE", container, src?.title ?? stem(dest));
    if (!it.folder) root = id;
    if (src) drafts.push({ type: "LINK_ADD", obj: id, args: { dst: src.id, rel: "FORKED_FROM" } });
  }
  if (state === "PROJECT" && gate?.area && !topDest) drafts.push({ type: "LINK_ADD", obj: root, args: { dst: gate.area, rel: "GOVERNED_BY" } });
  const r = await submit(z, drafts);
  if (!r.ok) {
    await undoFile();
    return r;
  }
  const made = drafts.flatMap((d) => (d.type === "CREATE" && d.obj ? [d.obj] : []));
  return { ok: true, undo: async () => (await submit(z, (topDest ? made : [root]).map((obj) => ({ type: "DISCARD", obj, args: {} })))).ok };
}
/** frontmatter と本文をつなぐ。本文のバイト列は変えない */
export function joinNote(z: Zones, fm: Record<string, unknown>, body: Uint8Array): Uint8Array {
  if (!Object.keys(fm).length) return body;
  const head = new TextEncoder().encode(`---\n${z.host.stringifyYaml(fm)}---\n`);
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}
/** タイトルを変える。フォルダだけは実際の名前も変える（§13.8） */
export async function rename(z: Zones, it: Item, title: string): Promise<Outcome> {
  if (isBlank(title)) return bad("BLANK_TITLE");
  const next = title.trim();
  if (next === it.name) return { ok: true };
  if (it.folder) {
    if (it.state === "ARCHIVE") return bad("FROZEN");
    const from = it.path;
    const to = z.freshPath(dirname(from), next, "", from);
    if (it.obj) {
      const old = it.obj.title;
      const r = await submit(z, [{ type: "SET_ATTR", obj: it.obj.id, args: { title: next } }]);
      if (!r.ok) return r;
      if (to !== from) await z.move(from, to);
      await z.projectAll([it.obj.id]);
      const id = it.obj.id;
      return { ok: true, undo: async () => {
        if (to !== from && !z.host.entry(from)) await z.move(to, from);
        return (await submit(z, [{ type: "SET_ATTR", obj: id, args: { title: old } }])).ok;
      } };
    }
    return moveFile(z, from, to);
  }
  if (!it.md && it.state === "ARCHIVE") return bad("FROZEN");
  if (!it.md) return moveFile(z, it.path, z.freshPath(dirname(it.path), next.replace(new RegExp(`\\.${extname(it.path)}$`, "i"), ""), extname(it.path)));
  const reg = await ensure(z, it);
  if (!reg.ok) return reg;
  const old = z.model.get(reg.id)?.title ?? it.name;
  const r = await submit(z, [{ type: "SET_ATTR", obj: reg.id, args: { title: next } }]);
  return r.ok ? { ok: true, undo: async () => (await submit(z, [{ type: "SET_ATTR", obj: reg.id, args: { title: old } }])).ok } : r;
}
/** 終了条件・期限・最初の一手 */
export async function setAttrs(z: Zones, o: Obj, args: ProjectAttrs & { renew?: boolean }): Promise<Outcome> {
  if (args.exit_criteria !== undefined && isBlank(args.exit_criteria)) return bad("BLANK_EXIT");
  const r = await submit(z, [{ type: "SET_ATTR", obj: o.id, args }]);
  return r.ok ? { ok: true, undo: async () => (await submit(z, [{ type: "SET_ATTR", obj: o.id, args: attrsOf(o) }])).ok } : r;
}
const notePath = (z: Zones, it: Item): string | null => {
  const p = it.obj ? z.path(it.obj.id) : it.path;
  return p && isNote(p) ? p : null;
};
/** frontmatter の tags だけを書く。操作としては記録しない（§13.8） */
export async function setTags(z: Zones, it: Item, change: (tags: string[]) => string[]): Promise<Outcome> {
  const path = notePath(z, it);
  if (!path) return bad("NOT_AN_OBJECT");
  if (it.state === "ARCHIVE") return bad("FROZEN");
  const id = it.obj?.id;
  const next = [...new Set(change(tagsOf(z.host.fm(path)?.tags)))];
  let before: unknown;
  await z.host.editFm(path, (fm) => {
    before = fm.tags;
    if (next.length) fm.tags = next;
    else delete fm.tags;
  });
  z.emit();
  return { ok: true, undo: async () => {
    // 元の書き方のまま戻す
    await z.host.editFm((id && z.path(id)) || path, (fm) => {
      if (before === undefined) delete fm.tags;
      else fm.tags = before;
    });
    z.emit();
    return true;
  } };
}
/** タグを付けるノート。フォルダは、下の階層まで含めた中のノート（フォルダノートも）に置き換える */
export function notesOf(z: Zones, items: Item[]): string[] {
  const out = new Set<string>();
  const add = (path: string | null): void => {
    const o = path ? z.objAt(path) : null;
    if (path && extname(path) === "md" && o?.effective !== "ARCHIVE" && (o?.discarded_at ?? null) === null) out.add(path);
  };
  for (const it of items) {
    if (it.missing || it.state === "ARCHIVE") continue;
    if (it.folder) for (const f of z.filesUnder(it.path)) add(f.path);
    else add(it.path);
  }
  return [...out];
}
export interface Tagged { done: number; failed: number; undo: () => Promise<boolean> }
/** 既に付いているノート（本文中のタグも、大文字小文字の違いも含む）には書かない。書けないノートがあっても残りは続ける */
export async function tagNotes(z: Zones, paths: string[], tag: string): Promise<Tagged> {
  const same = (x: string): boolean => x.toLowerCase() === tag.toLowerCase();
  const wrote: { id: string | null; path: string; before: unknown }[] = [];
  let failed = 0;
  for (const path of paths) {
    if (z.host.bodyTags(path).some(same)) continue;
    let before: unknown;
    let changed = false;
    try {
      await z.host.editFm(path, (fm) => {
        const old = tagsOf(fm.tags);
        if (old.some(same)) return;
        before = fm.tags;
        changed = true;
        fm.tags = [...old, tag];
      });
      if (changed) wrote.push({ id: z.objAt(path)?.id ?? null, path, before });
    } catch (e) {
      console.warn("Folder Zones", e);
      failed++;
    }
  }
  if (wrote.length) z.emit();
  const undo = async (): Promise<boolean> => {
    let ok = true;
    for (const w of wrote) {
      try {
        await z.host.editFm((w.id && z.path(w.id)) || w.path, (fm) => {
          const now = tagsOf(fm.tags);
          const left = now.filter((x) => x !== tag);
          // 後から足されたタグは残す。変わっていなければ、元の書き方のまま戻す
          if (left.join("\n") !== tagsOf(w.before).join("\n")) fm.tags = left;
          else if (w.before === undefined) delete fm.tags;
          else fm.tags = w.before;
        });
      } catch (e) {
        console.warn("Folder Zones", e);
        ok = false;
      }
    }
    z.emit();
    return ok;
  };
  return { done: wrote.length, failed, undo };
}
async function retag(z: Zones, it: Item, tag: string, from: string | null): Promise<Outcome> {
  const path = notePath(z, it);
  const r = await setTags(z, it, (l) => [...l.filter((t) => t !== from), tag]);
  if (r.ok && from && path && z.host.bodyTags(path).includes(from)) z.notify({ kind: "text", key: "tag.bodyLeft", args: { tag: from } });
  return r;
}
export const zoneOf = (it: Item): Zone => STATE_ZONE[it.state];
export { splitNote };
