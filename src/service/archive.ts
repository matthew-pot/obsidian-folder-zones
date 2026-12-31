import { chunksOf, type Manifest } from "../core/cas";
import type { Draft } from "../core/engine";
import { fileTitle, isNote } from "../core/files";
import { idTime } from "../core/hlc";
import { splitNote, userFm as splitUser } from "../core/note";
import { basename, dirname, extname, isInside, isSafePath, stem } from "../core/paths";
import { K } from "../core/projection";
import { DAY, type Obj, type OpenState, type Outcome as Ending, type Pin, type PinVia, type ProjectAttrs } from "../core/types";
import { canonical, derivedId, hash } from "../core/util";
import { create, joinNote, reasonOf, type GateInput, type Outcome } from "./moves";
import { settlePlaces } from "./reconcile";
import { dropPurged, emptiedBy } from "./subfolders";
import { BAD_YAML, type Item, type Zones } from "./zones";

export const PIN_LIMIT = 500;
const ATTACHMENT_LIMIT = 200 * 1024 * 1024;

/** 改変の検知で比べる値。path と ext は含めない（§6.1） */
export const contentKey = (m: Pick<Manifest, "fm"> & { body: { len: number; chunks: string[] } }): string => canonical({ fm: m.fm, body: m.body });

export async function snapshot(z: Zones, id: string, path: string, ext?: Manifest["ext"]): Promise<{ hash: string; manifest: Manifest }> {
  const { fm, body } = await z.contentOf(path);
  const m: Manifest = { kind: "folder-zones-manifest", v: 1, obj: id, path, fm, body: await z.cas.putContent(body, !isNote(path)), ...(ext?.length ? { ext } : {}) };
  // 書き出したものと同じ値に揃える（日付などが文字列になる）
  const plain = JSON.parse(canonical(m)) as Manifest;
  const h = await z.cas.putManifest(plain);
  z.manifests.set(h, plain);
  return { hash: h, manifest: plain };
}
export interface FreezeScope { members: Obj[]; pins: { obj: Obj; via: PinVia; depth: number }[]; ext: string[]; tooLarge: string[]; severed: number }

/** 凍結の対象を集める（§8.4 の 1・2）。何も変えない */
export function freezeScope(z: Zones, o: Obj): FreezeScope {
  const members = o.kind === "FOLDER" ? z.model.members(o.id) : [];
  const inside = new Set([o.id, ...members.map((m) => m.id)]);
  const folder = o.kind === "FOLDER" ? z.place(o) : null;
  const pins = new Map<string, { obj: Obj; via: PinVia; depth: number }>();
  const ext = new Set<string>();
  const tooLarge: string[] = [];
  const addFile = (p: string): void => {
    const e = z.host.entry(p);
    if (!e || e.folder) return;
    if (e.size > ATTACHMENT_LIMIT) tooLarge.push(p);
    else ext.add(p);
  };
  if (folder) for (const f of z.filesUnder(folder)) if (!z.objAt(f.path)) addFile(f.path);
  let ring = [o, ...members];
  for (let depth = 1; depth <= Math.max(1, z.settings.pinDepth) && ring.length; depth++) {
    const next: Obj[] = [];
    const pin = (t: Obj, via: PinVia): void => {
      if (inside.has(t.id) || t.discarded_at !== null || t.purged_at !== null || pins.size >= PIN_LIMIT) return;
      const had = pins.get(t.id);
      if (had) return;
      pins.set(t.id, { obj: t, via, depth });
      next.push(t);
    };
    for (const s of ring) {
      z.model.targets(s.id, "DEPENDS_ON").forEach((t) => pin(t, "EDGE"));
      const p = z.path(s.id);
      if (!p || s.stub) continue;
      // 埋め込みを先に数える。同じ相手へのリンクと埋め込みが両方あれば、埋め込みとして記録する
      for (const l of [...z.host.links(p)].sort((a, b) => Number(b.embed) - Number(a.embed))) {
        if (!l.path) continue;
        // PDF や画像は、分類してあってもなくても添付として残す
        const t = isNote(l.path) ? z.objAt(l.path) : null;
        if (t) pin(t, l.embed ? "EMBED" : "BODY_LINK");
        else if (!folder || !isInside(l.path, folder)) addFile(l.path);
      }
    }
    ring = next;
  }
  // 参照先のノートも当時の見た目で開けるよう、そこに埋め込まれた画像なども残す
  for (const { obj } of pins.values()) {
    const p = obj.stub ? null : z.path(obj.id);
    for (const l of p ? z.host.links(p) : []) if (l.embed && l.path && !(isNote(l.path) && z.objAt(l.path)) && !(folder && isInside(l.path, folder))) addFile(l.path);
  }
  const severed = [o, ...members].reduce((n, m) => n + z.model.users(m.id).filter((u) => !inside.has(u.id)).length, 0);
  return { members, pins: [...pins.values()], ext: [...ext].sort(), tooLarge, severed };
}
/** 凍結（§8.4）。CAS に書いて読み戻してから、操作を確定する */
export async function freeze(z: Zones, id: string, outcome?: Ending): Promise<Outcome> {
  let o = z.model.get(id);
  if (!o) return { ok: false, reason: { code: "NO_OBJECT" } };
  const before = o;
  if (o.kind === "FOLDER") {
    // 登録の漏れを先に埋める。配下の一覧が操作と合わないと棄却されるため
    const folder = z.place(o);
    if (!folder) return { ok: false, reason: { code: "MISSING_FILE" } };
    const drafts = await z.registerContents(folder, id, z.path(id) ?? "");
    if (drafts.length) {
      const r = await z.issue(drafts);
      if (!r.ok) return { ok: false, reason: reasonOf(r.rejection) };
    }
    const stray = z.model.members(id).filter((m) => !isInside(z.path(m.id) ?? "", folder));
    // 記録とファイルの場所が食い違っていれば、照合を先に済ませる
    if (stray.length && !(await settlePlaces(z, stray.map((m) => m.id)))) return { ok: false, reason: { code: "PLACE_MISMATCH" } };
  }
  o = z.model.get(id) ?? o;
  const scope = freezeScope(z, o);
  if ([o, ...scope.members].some((m) => !z.path(m.id))) return { ok: false, reason: { code: "MISSING_FILE" } };
  for (const m of [o, ...scope.members]) if (!(await z.readable(z.path(m.id) ?? ""))) return { ok: false, reason: { code: BAD_YAML } };
  for (const m of [o, ...scope.members]) if (m.file !== null && (z.host.entry(z.path(m.id) ?? "")?.size ?? 0) > ATTACHMENT_LIMIT) return { ok: false, reason: { code: "TOO_LARGE" } };
  const pre: Draft[] = o.state === "INBOX" ? [{ type: "TRANSITION", obj: id, args: { to: "RESOURCE" } }] : [];
  const ext: Manifest["ext"] = [];
  for (const p of scope.ext) ext.push({ path: p, ...(await z.cas.putContent(await z.host.read(p), true)) });
  const root = await snapshot(z, id, z.path(id) ?? "", ext);
  const members: Record<string, string> = {};
  for (const m of scope.members) members[m.id] = (await snapshot(z, m.id, z.path(m.id) ?? "")).hash;
  const pins: Pin[] = [];
  for (const p of scope.pins) {
    if (p.obj.state === "ARCHIVE" && p.obj.frozen_hash) pins.push({ target: p.obj.id, hash: p.obj.frozen_hash, via: p.via, depth: p.depth });
    else {
      const path = z.path(p.obj.id);
      if (path) pins.push({ target: p.obj.id, hash: (await snapshot(z, p.obj.id, path)).hash, via: p.via, depth: p.depth });
    }
  }
  const r = await z.issue([...pre, { type: "FREEZE", obj: id, args: { frozen_hash: root.hash, members, pins, ...(o.state === "PROJECT" ? { outcome: outcome ?? "DONE" } : {}) } }]);
  if (!r.ok) return { ok: false, reason: reasonOf(r.rejection) };
  for (const m of [o, ...scope.members]) await remember(z, m.id);
  await attest(z, [root.hash, ...Object.values(members)]);
  const op = r.ops[r.ops.length - 1]?.id ?? "";
  return {
    ok: true,
    undo: async () => {
      const back = await z.issue([
        { type: "UNFREEZE", obj: id, args: { to: before.state === "INBOX" ? "RESOURCE" : (before.state as OpenState), ...restoreAttrs(before), undo_of: op } },
        ...(before.state === "INBOX" ? [{ type: "TRANSITION", obj: id, args: { to: "INBOX" } } as Draft] : []),
      ]);
      return back.ok;
    },
  };
}
const restoreAttrs = (o: Obj): ProjectAttrs => ({ lease_until: o.lease_until, exit_criteria: o.exit_criteria, next_step: o.next_step });

/** 凍結を解く。非水和済みなら先に本文を戻す（§8.5） */
export async function unfreeze(z: Zones, o: Obj, to: OpenState, gate?: GateInput): Promise<Outcome> {
  if (o.stub) {
    const r = await rehydrate(z, o);
    if (!r.ok) return r;
  }
  const attrs: ProjectAttrs = to === "PROJECT" && gate ? { lease_until: gate.lease_until, exit_criteria: gate.exit_criteria, ...(gate.next_step ? { next_step: gate.next_step } : {}) } : {};
  const snap = z.model.snapshots(o.id).find((s) => !s.reopened);
  const r = await z.issue([
    { type: "UNFREEZE", obj: o.id, args: { to, ...attrs } },
    ...(to === "PROJECT" && gate?.area && z.model.area(o.id)?.id !== gate.area
      ? [...(z.model.area(o.id) ? [{ type: "LINK_REMOVE", obj: o.id, args: { dst: z.model.area(o.id)?.id ?? "", rel: "GOVERNED_BY" } } as Draft] : []), { type: "LINK_ADD", obj: o.id, args: { dst: gate.area, rel: "GOVERNED_BY" } } as Draft]
      : []),
  ]);
  if (!r.ok) return { ok: false, reason: reasonOf(r.rejection) };
  return { ok: true, undo: () => freeze(z, o.id, snap?.outcome === "DROPPED" ? "DROPPED" : "DONE").then((x) => x.ok) };
}

// ---- 改変の検知（§7.3 の L3） ----
interface Seen { mtime: number; size: number; hash: string }
export async function remember(z: Zones, id: string): Promise<void> {
  const o = z.model.get(id);
  const p = z.path(id);
  const e = p ? z.host.entry(p) : null;
  if (!o || !e) return;
  const all = z.env.bulk.get<Record<string, Seen>>("frozenSeen") ?? {};
  all[id] = { mtime: e.mtime, size: e.size, hash: o.frozen_hash ?? "" };
  z.env.bulk.set("frozenSeen", all);
}
/** 凍結中のファイルを1つ確かめる。変わっていれば隔離してから復旧する */
export async function inspectFrozen(z: Zones, o: Obj): Promise<"ok" | "unknown" | "repaired" | "waiting"> {
  const path = z.path(o.id);
  if (!path || o.state !== "ARCHIVE" || !o.frozen_hash || o.discarded_at !== null) return "unknown";
  const e = z.host.entry(path);
  const seen = (z.env.bulk.get<Record<string, Seen>>("frozenSeen") ?? {})[o.id];
  if (e && seen && seen.hash === o.frozen_hash && seen.mtime === e.mtime && seen.size === e.size) return "ok";
  const m = await z.manifest(o.frozen_hash);
  if (!m) return "unknown";
  const raw = await z.host.read(path);
  const note = isNote(path);
  const n = note ? splitNote(raw) : { yaml: null, body: raw };
  const fm = n.yaml === null ? {} : (z.host.parseYaml(n.yaml) ?? {});
  const rev = fm[K.rev];
  // 他端末の操作（非水和など）の到着待ちなら、改変とは見なさない
  if (typeof rev === "string" && rev !== o.last_op && !z.engine.received(rev)) return "waiting";
  if (isStub(fm)) {
    if (o.stub) {
      if (!sameBytes(n.body, STUB_NOTE)) {
        if (!(await matches(z, m, splitUser(fm), n.body))) await quarantine(z, o, path, splitUser(fm), n.body);
        await writeStub(z, o, m, path);
      }
      await remember(z, o.id);
      return "ok";
    }
    await writeBack(z, o, m, path);
    return "repaired";
  }
  // 読めないプロパティは、ファイル全体を変更後の内容として残す
  const broken = n.yaml !== null && z.host.parseYaml(n.yaml) === null;
  const user = splitUser(fm);
  const body = broken ? raw : n.body;
  const same = await matches(z, m, user, body);
  if (same) {
    // 本文が戻っているのに DB がスタブなら、スタブに書き直す
    if (o.stub && note) await writeStub(z, o, m, path);
    await remember(z, o.id);
    return "ok";
  }
  const original = await z.cas.getContent(m.body);
  if (!original) {
    z.addConflict({ key: `corrupt:${o.frozen_hash}`, kind: "corrupt", obj: o.id, path });
    return "unknown";
  }
  await quarantine(z, o, path, user, body);
  await writeBack(z, o, m, path);
  return "repaired";
}
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
async function matches(z: Zones, m: Manifest, fm: Record<string, unknown>, body: Uint8Array): Promise<boolean> {
  if (body.length !== m.body.len || canonical(JSON.parse(canonical(fm))) !== canonical(m.fm)) return false;
  const original = await z.cas.getContent(m.body);
  return !!original && sameBytes(original, body);
}
const isStub = (fm: Record<string, unknown>): boolean => typeof fm[K.body] === "string";

/** 変更後の内容を、新しい INBOX のノートとして残す */
async function quarantine(z: Zones, o: Obj, path: string, fm: Record<string, unknown>, body: Uint8Array): Promise<void> {
  const id = derivedId("quarantine", [o.id, hash(body), canonical(fm)], (x) => {
    const had = z.model.get(x);
    return !!had && had.purged_at !== null;
  });
  if (!z.model.get(id)) {
    const note = isNote(path);
    const to = z.freshPath(z.looseDir(), `${stem(path)} (changed)`, extname(path));
    await z.host.write(to, note ? joinNote(z, { [K.id]: id, ...fm }, body) : body);
    z.scan();
    z.locate(id, to);
    await z.issue([
      { type: "CREATE", obj: id, args: { kind: "NOTE", state: "INBOX", title: note ? `${o.title} (changed)` : fileTitle(to), path: to } },
      { type: "LINK_ADD", obj: id, args: { dst: o.id, rel: "FORKED_FROM", ...(note && o.frozen_hash ? { base: o.frozen_hash } : {}) } },
    ]);
  }
  z.addConflict({ key: `quarantine:${id}`, kind: "quarantine", obj: id, path, data: { frozen: o.id } });
}
/** 凍結時の内容をファイルに書き戻す */
async function writeBack(z: Zones, o: Obj, m: Manifest, path: string): Promise<boolean> {
  const body = await z.cas.getContent(m.body);
  if (!body) return false;
  if (o.stub && isNote(path)) return writeStub(z, o, m, path);
  await z.host.write(path, isNote(path) ? joinNote(z, { ...m.fm, ...z.viewOf(o, path) }, body) : body);
  await z.projectOne(o.id);
  await remember(z, o.id);
  return true;
}
/** 消えたファイル・動いたファイルを CAS から作り直す */
export async function recover(z: Zones, o: Obj, to?: string): Promise<boolean> {
  const m = o.frozen_hash ? await z.manifest(o.frozen_hash) : null;
  if (!m) return false;
  const path = to ?? m.path;
  if (!isSafePath(path) || z.host.entry(path)) return false;
  const body = await z.cas.getContent(m.body);
  if (!body) return false;
  await z.host.write(path, isNote(path) ? joinNote(z, { ...m.fm, [K.id]: o.id }, body) : body);
  z.scan();
  z.locate(o.id, path);
  if (o.stub && isNote(path)) await writeStub(z, o, m, path);
  else await z.projectOne(o.id);
  await remember(z, o.id);
  return true;
}

// ---- 非水和（§2.4、§8.5） ----
async function writeStub(z: Zones, o: Obj, m: Manifest, path: string): Promise<boolean> {
  const links = [...new Set(z.host.links(path).flatMap((l) => (l.path ? [`[[${z.host.linkText(l.path, path)}]]`] : [])))].sort();
  const view = { ...z.viewOf(o, path), [K.body]: o.frozen_hash ?? "", ...(links.length ? { [K.links]: links } : {}) };
  await z.host.write(path, joinNote(z, { ...m.fm, ...view }, STUB_NOTE));
  await remember(z, o.id);
  return true;
}
const STUB_NOTE = new TextEncoder().encode("> [!folder-zones-stub] The text of this note is in the archive. Open it with Folder Zones, or see _folder-zones/README.txt.\n");

/** 非水和してよいか。だめなら理由 */
export async function dehydratable(z: Zones, o: Obj, manual: boolean): Promise<string | null> {
  if (o.state !== "ARCHIVE" || o.archived_from === "MEMBER" || o.file !== null) return "NOT_FROZEN_ROOT";
  if (o.stub) return "ALREADY_THERE";
  if (o.discarded_at !== null) return "DISCARDED";
  if (!manual && z.host.now() - (o.archived_at ?? 0) < z.settings.dehydrateDays * DAY) return "TOO_SOON";
  const all = [o, ...z.model.members(o.id)];
  for (const x of all) if (!x.frozen_hash || (await z.cas.verify(x.frozen_hash)).state !== "ok") return "CAS_NOT_OK";
  const others = z.engine.devices().filter((d) => d.cut === null && !d.me);
  if (manual && !others.length) return null;
  for (const x of all) {
    const ok = z.engine.db.all<{ dev: string; verified_at: number }>("SELECT dev, verified_at FROM attestations WHERE manifest_hash=(SELECT frozen_hash FROM objects WHERE obj_id=?)", x.id)
      .some((a) => a.dev !== z.engine.dev && others.some((d) => d.dev === a.dev) && z.host.now() - a.verified_at < 90 * DAY);
    if (!ok) return "NO_OTHER_COPY";
  }
  return null;
}
export async function dehydrate(z: Zones, o: Obj, manual = false): Promise<Outcome> {
  const why = await dehydratable(z, o, manual);
  if (why) return { ok: false, reason: { code: why } };
  const r = await z.engine.issue([{ type: "DEHYDRATE", obj: o.id, args: {} }]);
  if (!r.ok) return { ok: false, reason: reasonOf(r.rejection) };
  await settleStubs(z, [o.id, ...z.model.members(o.id).map((m) => m.id)]);
  return { ok: true, undo: () => rehydrate(z, z.model.get(o.id) as Obj).then((x) => x.ok) };
}
/** ファイルがスタブかどうかを、DB の状態に合わせる */
export async function settleStubs(z: Zones, ids: string[]): Promise<void> {
  for (const id of ids) {
    const o = z.model.get(id);
    const path = z.path(id);
    // ノート以外のファイルは、案内文に置き換えられないので、そのまま残す
    if (!o || !path || !isNote(path) || o.state !== "ARCHIVE" || !o.frozen_hash) continue;
    const has = isStub(z.host.fm(path) ?? {});
    if (has === o.stub) continue;
    const m = await z.manifest(o.frozen_hash);
    if (!m) continue;
    if (o.stub) {
      // 本文を消す前に、凍結時の内容と同じかを確かめる
      const { fm, body } = await z.contentOf(path);
      if (!(await matches(z, m, fm, body))) {
        if (!(await z.cas.getContent(m.body))) continue;
        await quarantine(z, o, path, fm, body);
      }
      await writeStub(z, o, m, path);
    } else await writeBack(z, o, m, path);
  }
}
export async function rehydrate(z: Zones, o: Obj): Promise<Outcome> {
  const all = [o, ...z.model.members(o.id)];
  for (const x of all) {
    const m = x.frozen_hash ? await z.manifest(x.frozen_hash) : null;
    if (!m || !(await z.cas.getContent(m.body))) return { ok: false, reason: { code: "CAS_NOT_OK" } };
  }
  const r = await z.engine.issue([{ type: "REHYDRATE", obj: o.id, args: {} }]);
  if (!r.ok) return { ok: false, reason: reasonOf(r.rejection) };
  await settleStubs(z, all.map((x) => x.id));
  return { ok: true };
}

// ---- 完全な削除（§4.6、§13.9） ----
export interface PendingPurge { op: string; obj: string; at: number; erase: boolean; title: string; ids: string[]; force?: boolean }
export const pendingPurges = (z: Zones): PendingPurge[] => z.env.bulk.get<PendingPurge[]>("purges") ?? [];
const savePurges = (z: Zones, l: PendingPurge[]): void => z.env.bulk.set("purges", l);

export async function purge(z: Zones, o: Obj, erase: boolean): Promise<Outcome> {
  const ids = [o.id, ...z.model.members(o.id, true).map((m) => m.id), ...[...z.model.objs.values()].filter((x) => x.discarded_op === o.discarded_op && x.id !== o.id).map((x) => x.id)];
  const r = await z.engine.issue([{ type: "PURGE", obj: o.id, args: erase ? { erase } : {} }]);
  if (!r.ok) return { ok: false, reason: reasonOf(r.rejection) };
  savePurges(z, [...pendingPurges(z), { op: r.ops[0]?.id ?? "", obj: o.id, at: z.host.now(), erase, title: o.title, ids: [...new Set(ids)] }]);
  await runPurges(z);
  return { ok: true };
}
/** 安定し、今も採用されている PURGE だけを実行する。ここより前にファイルを消してはならない */
export async function runPurges(z: Zones): Promise<void> {
  const left: PendingPurge[] = [];
  const gone: string[] = [];
  let ran = false;
  for (const p of pendingPurges(z)) {
    const s = z.engine.status(p.op);
    if (s === "rejected") continue;
    if (s !== "adopted" && !p.force) {
      left.push(p);
      continue;
    }
    ran = true;
    const o = z.model.get(p.obj);
    const path = z.path(p.obj);
    if (o && path && o.purged_at !== null) {
      const target = z.place(o) ?? path;
      // フォルダに後から入った、完全削除の対象でないノートがあれば、フォルダごとは消さない
      const strays = o.kind === "FOLDER" && target !== path && (holdsUnmanaged(z, target) || z.filesUnder(target).some((f) => {
        const x = z.objAt(f.path);
        return x ? x.purged_at === null : extname(f.path) === "md";
      }));
      if (strays) {
        gone.push(...emptiedBy(z, target, (id) => p.ids.includes(id)));
        for (const id of p.ids) {
          const q = z.path(id);
          if (q && z.model.get(id)?.purged_at !== null) await z.host.trash(q);
        }
      } else if (z.host.entry(target)) {
        await z.host.trash(target);
        if (o.kind === "FOLDER") gone.push(target);
      }
    }
    for (const id of p.ids) z.clearConflict(`missing:${id}`);
    if (p.erase && !(await erase(z, new Set(p.ids)))) left.push({ ...p, force: true });
  }
  savePurges(z, left);
  z.scan();
  if (ran) dropPurged(z, gone);
  z.emit();
}
/** 管理外にしたものが中にあるか。あれば、フォルダごとは消せない */
const holdsUnmanaged = (z: Zones, folder: string): boolean =>
  (z.children.get(folder) ?? []).some((f) => z.scope(f.path, f.folder).at === "unmanaged" || (f.folder && holdsUnmanaged(z, f.path)));
export function forcePurge(z: Zones, op: string): Promise<void> {
  savePurges(z, pendingPurges(z).map((p) => (p.op === op ? { ...p, force: true } : p)));
  return runPurges(z);
}
/** 対象のスナップショットからしかたどれないチャンクだけを消す。判断できなければ消さない */
async function erase(z: Zones, ids: Set<string>): Promise<boolean> {
  const doomed = z.engine.db.all<{ h: string }>("SELECT lower(hex(frozen_hash)) AS h FROM archive_snapshots WHERE erased_op IS NOT NULL AND obj_id IN (SELECT value FROM json_each(?))", JSON.stringify([...ids])).map((r) => `b3:${r.h}`);
  if (!doomed.length) return true;
  const kept = await z.cas.reachable(z.model.manifests(ids));
  if (!kept) return false;
  for (const h of doomed) {
    const m = await z.cas.getManifest(h);
    for (const c of m ? [h, ...chunksOf(m)] : [h]) if (!kept.has(c)) await z.cas.remove(c);
    z.manifests.delete(h);
  }
  return true;
}
/** このノートの版をピン留めしている、ほかのアーカイブ */
export function pinnedBy(z: Zones, ids: string[]): Obj[] {
  const rows = z.engine.db.all<{ obj_id: string }>("SELECT DISTINCT s.obj_id FROM pins p JOIN archive_snapshots s ON s.snap_op=p.snap_op WHERE p.target_id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
  return rows.flatMap((r) => z.model.get(r.obj_id) ?? []).filter((o) => !ids.includes(o.id));
}

// ---- 定期検査・証明・GC（§6.4、§6.5） ----
export async function attest(z: Zones, hashes: string[]): Promise<void> {
  const ok: string[] = [];
  for (const h of new Set(hashes)) if ((await z.cas.verify(h)).state === "ok") ok.push(h);
  if (ok.length) await z.engine.ackIfDue(ok);
}
/** 1回に budget バイトまで読み、90 日で一巡させる */
export async function scrub(z: Zones, budget = 50 * 1024 * 1024): Promise<number> {
  const done = z.env.bulk.get<Record<string, number>>("scrubbed") ?? {};
  const now = z.host.now();
  const own = z.model.snapshots().filter((s) => !s.erased);
  const todo = own.filter((s) => now - (done[s.hash] ?? 0) > 90 * DAY).sort((a, b) => (done[a.hash] ?? 0) - (done[b.hash] ?? 0));
  let used = 0;
  const good: string[] = [];
  for (const s of todo) {
    if (used >= budget) break;
    const m = await z.cas.getManifest(s.hash);
    used += (m?.body.len ?? 0) + (m?.ext ?? []).reduce((n, x) => n + x.len, 0) + 1000;
    const r = await z.cas.verify(s.hash);
    if (r.state === "missing") continue; // まだ届いていないだけかもしれない
    if (r.state === "corrupt" && !(await repair(z, s.obj, s.hash, r.bad))) {
      z.addConflict({ key: `corrupt:${s.hash}`, kind: "corrupt", obj: s.obj });
      continue;
    }
    done[s.hash] = now;
    z.clearConflict(`corrupt:${s.hash}`);
    good.push(s.hash);
  }
  z.env.bulk.set("scrubbed", done);
  if (good.length) await z.engine.ackIfDue(good);
  return used;
}
/** 水和済みのファイルから作り直せるなら書き直し、できなければ退避する */
async function repair(z: Zones, id: string, h: string, bad: string[]): Promise<boolean> {
  const o = z.model.get(id);
  const path = z.path(id);
  if (o?.frozen_hash === h && (!o.stub || !isNote(path ?? "")) && path) {
    const old = await z.manifest(h);
    const { fm, body } = await z.contentOf(path);
    if (old && canonical(JSON.parse(canonical(fm))) === canonical(old.fm)) {
      for (const c of bad) z.cas.condemned.add(c);
      const again = await z.cas.putContent(body, !isNote(path));
      for (const x of old.ext ?? []) if (z.host.entry(x.path)) await z.cas.putContent(await z.host.read(x.path), true);
      if (canonical(again) === canonical(old.body)) await z.cas.putManifest(old);
      if ((await z.cas.verify(h)).state === "ok") return true;
    }
  }
  for (const c of bad) if ((await z.cas.check(c)) === "corrupt") await z.cas.setAside(c);
  return false;
}
interface GcList { at: number; chunks: string[] }
/** 2段階の GC。既定は無効。安定していない操作があれば何もしない */
export async function collectGarbage(z: Zones): Promise<{ marked: number; removed: number } | null> {
  if (!z.settings.gc || z.engine.stableIndex() < z.engine.ops.length) return null;
  const live = await z.cas.reachable(z.model.manifests());
  if (!live) return null;
  const now = z.host.now();
  const kept: GcList[] = [];
  let removed = 0;
  for (const g of z.env.bulk.get<GcList[]>("gc") ?? []) {
    if (now - g.at < 90 * DAY) {
      kept.push(g);
      continue;
    }
    for (const c of g.chunks) {
      if (live.has(c)) continue;
      await z.cas.remove(c);
      removed++;
    }
  }
  const listed = new Set(kept.flatMap((g) => g.chunks));
  const fresh = (await z.cas.all()).filter((c) => !live.has(c) && !listed.has(c));
  if (fresh.length) {
    kept.push({ at: now, chunks: fresh });
    await z.env.io.write(`_folder-zones/cas/trash/${new Date(now).toISOString().slice(0, 10)}.json`, new TextEncoder().encode(canonical(fresh)));
  }
  z.cas.condemned = new Set(kept.flatMap((g) => g.chunks));
  z.env.bulk.set("gc", kept);
  return { marked: fresh.length, removed };
}

// ---- フォーク（§7.2、§8.1） ----
/** 共有 Resource を Project 用に複製する。text は保留していた変更を含む本文 */
export async function forkForProject(z: Zones, source: Obj, project: Obj, text?: Uint8Array): Promise<{ ok: true; id: string; path: string } | { ok: false; reason: { code: string } }> {
  const path = z.path(source.id);
  if (!path) return { ok: false, reason: { code: "MISSING_FILE" } };
  const base = await snapshot(z, source.id, path);
  const { fm, body } = await z.contentOf(path);
  const folder = project.kind === "FOLDER" ? z.place(project) : null;
  const made = await create(z, { title: source.title, ...(folder ? { folder } : { zone: "resources" as const }), body: "" });
  if (!made.ok) return made;
  await z.host.editFm(made.path, (x) => void Object.assign(x, fm));
  await replaceBody(z, made.path, text ?? body);
  const drafts: Draft[] = [{ type: "LINK_ADD", obj: made.id, args: { dst: source.id, rel: "FORKED_FROM", base: base.hash } }];
  if (!folder) {
    if (z.model.targets(project.id, "DEPENDS_ON").some((t) => t.id === source.id)) drafts.push({ type: "LINK_REMOVE", obj: project.id, args: { dst: source.id, rel: "DEPENDS_ON" } });
    drafts.push({ type: "LINK_ADD", obj: project.id, args: { dst: made.id, rel: "DEPENDS_ON" } });
  }
  const r = await z.issue(drafts);
  return r.ok ? { ok: true, id: made.id, path: made.path } : { ok: false, reason: reasonOf(r.rejection) };
}
export async function replaceBody(z: Zones, path: string, body: Uint8Array): Promise<void> {
  const head = splitNote(await z.host.read(path)).head;
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  await z.host.write(path, out);
}
/** 凍結したものを元に、新しい Project を始める。元のアーカイブは変わらない */
export async function forkArchive(z: Zones, o: Obj, gate: GateInput): Promise<{ ok: true; path: string } | { ok: false; reason: { code: string } }> {
  const all = [o, ...z.model.members(o.id)];
  const contents: { obj: Obj; m: Manifest; body: Uint8Array }[] = [];
  for (const x of all) {
    const m = x.frozen_hash ? await z.manifest(x.frozen_hash) : null;
    const body = m && (await z.cas.getContent(m.body));
    if (!m || !body) return { ok: false, reason: { code: "CAS_NOT_OK" } };
    contents.push({ obj: x, m, body });
  }
  const root = contents[0];
  if (!root) return { ok: false, reason: { code: "NO_OBJECT" } };
  if (o.file !== null) return forkFile(z, o, root.m, root.body, gate);
  const made = await create(z, { title: o.title, zone: "projects", asFolder: o.kind === "FOLDER", attrs: gate });
  if (!made.ok) return made;
  await z.host.editFm(made.path, (x) => void Object.assign(x, root.m.fm));
  await replaceBody(z, made.path, root.body);
  const drafts: Draft[] = [{ type: "LINK_ADD", obj: made.id, args: { dst: o.id, rel: "FORKED_FROM", base: o.frozen_hash ?? undefined } }];
  if (o.kind === "FOLDER") {
    const from = dirname(root.m.path);
    const to = dirname(made.path);
    for (const c of contents.slice(1)) {
      const dest = isInside(c.m.path, from) && isSafePath(c.m.path) ? to + c.m.path.slice(from.length) : `${to}/${basename(c.m.path)}`;
      await z.host.write(dest, joinNote(z, c.m.fm, c.body));
    }
    for (const x of root.m.ext ?? []) {
      const data = isInside(x.path, from) && isSafePath(x.path) ? await z.cas.getContent(x) : null;
      if (data) await z.host.write(to + x.path.slice(from.length), data);
    }
    z.scan();
    z.locate(made.id, made.path);
    const reg = await z.registerContents(to, made.id, made.path);
    drafts.push(...reg);
    for (const c of contents.slice(1)) {
      const id = z.ids.get(to + c.m.path.slice(from.length));
      if (id) drafts.push({ type: "LINK_ADD", obj: id, args: { dst: c.obj.id, rel: "FORKED_FROM", base: c.obj.frozen_hash ?? undefined } });
    }
  }
  const r = await z.issue(drafts);
  return r.ok ? { ok: true, path: made.path } : { ok: false, reason: reasonOf(r.rejection) };
}
async function forkFile(z: Zones, o: Obj, m: Manifest, body: Uint8Array, gate: GateInput): Promise<{ ok: true; path: string } | { ok: false; reason: { code: string } }> {
  const path = z.freshFor(z.looseDir(), m.path, false);
  await z.host.write(path, body);
  z.scan();
  const reg = await z.registerNote(path, null);
  const r = await z.issue([
    ...reg.drafts,
    { type: "TRANSITION", obj: reg.id, args: { to: "PROJECT", lease_until: gate.lease_until, exit_criteria: gate.exit_criteria, ...(gate.next_step ? { next_step: gate.next_step } : {}) } },
    ...(gate.area ? [{ type: "LINK_ADD", obj: reg.id, args: { dst: gate.area, rel: "GOVERNED_BY" } } as Draft] : []),
    { type: "LINK_ADD", obj: reg.id, args: { dst: o.id, rel: "FORKED_FROM" } },
  ]);
  if (r.ok) return { ok: true, path };
  await z.host.trash(path);
  z.scan();
  return { ok: false, reason: reasonOf(r.rejection) };
}
/** 凍結からの経過の表示に使う */
export const frozenAt = (snapOp: string): number => idTime(snapOp);
export type { Item };
