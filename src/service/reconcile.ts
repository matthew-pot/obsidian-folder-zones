// ファイルと記録の照合（§2.5、§5.2、§10.3）。食い違いは常にファイルの場所に合わせて直す
import type { Draft } from "../core/engine";
import { isNote } from "../core/files";
import { isOpId } from "../core/hlc";
import { splitNote } from "../core/note";
import { dirname, extname, isInside, stem } from "../core/paths";
import { K, put, sameView, writeInto } from "../core/projection";
import { DAY, type Obj } from "../core/types";
import { canonical, derivedId, isUuid } from "../core/util";
import { inspectFrozen, pendingPurges, recover, settleStubs } from "./archive";
import { reasonOf, rename, type Outcome } from "./moves";
import type { Conflict, Zones } from "./zones";

export const WAIT = { arrival: DAY, stale: 7 * DAY, duplicate: 10 * 60_000, settle: 5_000 };

const asText = (v: unknown): string => (typeof v === "string" ? v : "");
/** 初めて見た時刻を覚えておく。条件が消えたら忘れる */
class Since {
  private readonly now: Record<string, number>;
  private readonly next: Record<string, number> = {};
  constructor(private readonly z: Zones, private readonly name: string) {
    this.now = z.env.bulk.get<Record<string, number>>(name) ?? {};
  }
  age(key: string): number {
    const t = this.now[key] ?? this.z.host.now();
    this.next[key] = t;
    return this.z.host.now() - t;
  }
  save(): void {
    if (canonical(this.now) !== canonical(this.next)) this.z.env.bulk.set(this.name, this.next);
  }
}
const checked = new WeakMap<Zones, Map<string, string>>();

export async function reconcile(z: Zones): Promise<void> {
  if (z.busy || z.engine.blocked || z.settings.paused) return;
  z.busy++;
  try {
    z.scan();
    const marks = checked.get(z) ?? new Map<string, string>();
    checked.set(z, marks);
    const unknown = new Since(z, "sinceUnknown");
    const place = new Since(z, "sincePlace");
    const missing = new Since(z, "sinceMissing");
    const double = new Since(z, "sinceDouble");
    for (const [id, path] of [...z.paths]) {
      const o = z.model.get(id);
      if (!o) {
        // 作った操作がまだ届いていない
        if (unknown.age(id) >= WAIT.arrival) z.addConflict({ key: `unarrived:${id}`, kind: "unarrived", path });
        continue;
      }
      z.clearConflict(`unarrived:${id}`);
      z.clearConflict(`missing:${id}`);
      if (o.purged_at !== null) {
        if (!pendingPurges(z).some((p) => p.ids.includes(id)) && unknown.age(`purged:${id}`) >= WAIT.arrival) z.addConflict({ key: `purged:${id}`, kind: "purged-file", obj: id, path });
        continue;
      }
      const e = z.host.entry(path);
      if (!e || (isNote(path) && !z.host.indexed(path))) continue;
      const mark = `${path}/${e.mtime}/${o.last_op}`;
      const until = z.pendingRemote.get(id);
      // 写しがもう今の操作に追いついているなら、待たずに見る（待つ間の手の編集を上書きしない）
      const arrived = until !== undefined && (until <= z.host.now() || z.host.fm(path)?.[K.rev] === o.last_op);
      if (arrived) z.pendingRemote.delete(id);
      const fresh = z.recheck.delete(path) || arrived;
      if (!isNote(path)) z.pendingRemote.delete(id);
      else if ((fresh || marks.get(id) !== mark) && !z.pendingRemote.has(id)) {
        if ((await syncFrontmatter(z, o, path, unknown)) !== "waiting") marks.set(id, `${path}/${z.host.entry(path)?.mtime ?? 0}/${z.model.get(id)?.last_op ?? ""}`);
      }
      const now = z.model.get(id);
      if (now?.state === "ARCHIVE") {
        await settleStubs(z, [id]);
        await inspectFrozen(z, now);
      }
      if (now && now.discarded_at === null) await checkPlace(z, now, path, place);
    }
    await z.recordFiles();
    await resolveDuplicates(z, double);
    await resolveFolderNotes(z);
    await registerNew(z);
    await findMissing(z, missing);
    z.keepPaths();
    for (const s of [unknown, place, missing, double]) s.save();
  } finally {
    z.busy--;
    z.emit();
  }
}

/** §5.2 の表。手動の編集・到着待ち・古い写しを見分ける */
async function syncFrontmatter(z: Zones, o: Obj, path: string, unknown: Since): Promise<"done" | "waiting"> {
  const fm = z.host.fm(path) ?? {};
  const rev = fm[K.rev];
  const codec = z.codec(path);
  if (typeof rev !== "string" || !isOpId(rev)) {
    await z.projectOne(o.id);
    return "done";
  }
  if (!z.engine.received(rev)) {
    if (unknown.age(`rev:${rev}`) >= WAIT.arrival) z.addConflict({ key: `rev:${rev}`, kind: "unarrived", obj: o.id, path });
    return "waiting";
  }
  z.clearConflict(`rev:${rev}`);
  const current = z.viewOf(o, path);
  if (rev !== o.last_op) {
    const w = z.written.get(o.id);
    const mixed = w?.rev === rev && !sameView(fm, JSON.parse(w.view) as Record<string, unknown>, codec);
    if (mixed) z.addConflict({ key: `edit:${o.id}:${rev}`, kind: "edit", obj: o.id, path, data: { title: asText(fm[K.title]), state: asText(fm[K.state]) } });
    await z.projectOne(o.id);
    return "done";
  }
  const r = put(o, fm, current, codec);
  if (r.kind === "ops") {
    const title = r.drafts.find((d) => d.type === "SET_ATTR" && d.args.title !== undefined);
    const res = await z.issue(r.drafts);
    if (!res.ok) {
      await z.projectOne(o.id);
      z.notify({ kind: "text", key: "edit.refused", args: { name: o.title, reason: reasonOf(res.rejection).code } });
    } else if (o.kind === "FOLDER" && title?.type === "SET_ATTR") {
      // フォルダのタイトルは、実際のフォルダの名前と揃える
      const folder = z.place(o);
      const it = folder ? z.itemAt(folder) : null;
      if (it) await rename(z, { ...it, name: "" }, title.args.title ?? "");
    }
    return "done";
  }
  // 同じ値でも表記が正規形でなければ直す。拒否したときも戻すのは自分のキーだけ
  const changed = await z.projectOne(o.id);
  if (r.kind === "refuse") z.notify({ kind: "text", key: "edit.refused", args: { name: o.title, reason: r.reason } });
  else if (changed && fm[K.lease] !== undefined && fm[K.lease] !== z.host.fm(path)?.[K.lease]) z.notify({ kind: "text", key: "edit.normalized", args: { name: o.title } });
  return "done";
}

/** ファイルの場所と記録の所属を比べる */
async function checkPlace(z: Zones, o: Obj, path: string, since: Since): Promise<void> {
  if (o.kind === "FOLDER" && !z.place(o)) {
    if (since.age(`lost:${o.id}`) >= WAIT.arrival) z.addConflict({ key: `folder-lost:${o.id}`, kind: "folder-lost", obj: o.id, path });
    return;
  }
  z.clearConflict(`folder-lost:${o.id}`);
  const at = z.containerAt(o.kind === "FOLDER" ? (z.place(o) ?? path) + "/x.md" : path, o.id);
  const key = `place:${o.id}`;
  const scope = z.scope(path, false);
  if (at === undefined && scope.at !== "top") return;
  const to = at?.id ?? null;
  if (at !== undefined && to === o.container) return z.clearConflict(key);
  // 入っているフォルダごと動いただけなら、フォルダの方で扱う
  const box = o.container ? z.model.get(o.container) : null;
  const home = box ? z.place(box) : null;
  if ((at === undefined || o.state === "ARCHIVE") && home && isInside(path, home)) return z.clearConflict(key);
  if (o.state === "ARCHIVE") {
    if (o.archived_from === "MEMBER") z.addConflict({ key: `gone:${o.id}`, kind: "frozen-gone", obj: o.id, path });
    else if (to) z.addConflict({ key, kind: "place", obj: o.id, path, reason: "FROZEN" });
    return;
  }
  const age = since.age(`${o.id}>${at === undefined ? path : to}`);
  const old = o.prev_container !== null && (to ?? "") === o.prev_container;
  if (at === undefined && o.container === null && o.state !== "INBOX" && o.state !== "MEMBER") {
    // 分類してあるものが未登録のフォルダに入った。親の名前が外で変わっただけかもしれないので、分類を消す前に尋ねる
    if (age >= WAIT.arrival) z.addConflict({ key, kind: "place", obj: o.id, path });
    return;
  }
  if (old) {
    // 古い写しかもしれない。自動では書き戻さない
    if (age >= WAIT.stale) z.addConflict({ key, kind: "place", obj: o.id, path, reason: "OLD_PLACE" });
    return;
  }
  if (age >= WAIT.arrival) await settlePlaces(z, [o.id]);
}
/** いまのファイルの場所に合わせて PLACE を発行する */
export async function settlePlaces(z: Zones, ids: string[], undo_of?: string): Promise<boolean> {
  let all = true;
  for (const id of ids) {
    const o = z.model.get(id);
    const path = z.path(id);
    if (!o || !path) {
      all = false;
      continue;
    }
    let at = z.containerAt(o.kind === "FOLDER" ? (z.place(o) ?? path) + "/x.md" : path, id);
    if (at === undefined) {
      const scope = z.scope(path, false);
      if (scope.at !== "top") {
        all = false;
        continue;
      }
      const reg = await z.registerFolder(scope.top);
      const r = await z.issue(reg.drafts);
      if (!r.ok) {
        all = false;
        continue;
      }
      at = z.model.get(reg.id) ?? null;
    }
    if ((at?.id ?? null) === (z.model.get(id)?.container ?? null)) continue;
    const r = await z.issue([{ type: "PLACE", obj: id, args: { to: at?.id ?? null, ...(at ? {} : { state: "INBOX" }), ...(undo_of ? { undo_of } : {}) } }]);
    if (r.ok) z.clearConflict(`place:${id}`);
    else {
      all = false;
      z.addConflict({ key: `place:${id}`, kind: "place", obj: id, path, reason: r.rejection.reason });
    }
  }
  return all;
}

async function resolveDuplicates(z: Zones, since: Since): Promise<void> {
  for (const [id, extra] of [...z.duplicates]) {
    const main = z.path(id);
    if (!main || !z.model.get(id)) continue;
    for (const p of extra) {
      if (since.age(`${id}@${p}`) < WAIT.duplicate || !z.host.entry(p)) continue;
      const key = `duplicate:${id}@${p}`;
      if ((await z.bodyHash(p)) === (await z.bodyHash(main))) {
        z.addConflict({ key, kind: "duplicate", obj: id, path: p });
        continue;
      }
      const fresh = derivedId("duplicate", [id, p], (x) => !!z.model.get(x) && z.path(x) !== p);
      const box = z.containerAt(p);
      await z.host.editFm(p, (fm) => {
        writeInto(fm, { [K.id]: fresh }, { now: stem(p), stem: stem(p) });
      });
      z.scan();
      z.locate(fresh, p);
      if (!z.model.get(fresh)) {
        await z.issue([
          { type: "CREATE", obj: fresh, args: { kind: "NOTE", state: "INBOX", title: stem(p), path: p, ...(box ? { container: box.id } : {}) } },
          { type: "LINK_ADD", obj: fresh, args: { dst: id, rel: "FORKED_FROM" } },
        ]);
      }
    }
  }
}
/** 1つのフォルダに2つのフォルダノートがあれば、先に作られた方を残す */
async function resolveFolderNotes(z: Zones): Promise<void> {
  const by = new Map<string, Obj[]>();
  for (const o of z.model.live()) {
    if (o.kind !== "FOLDER") continue;
    const p = z.path(o.id);
    if (p) by.set(dirname(p), [...(by.get(dirname(p)) ?? []), o]);
  }
  for (const [folder, l] of by) {
    if (l.length < 2 || !folder) continue;
    const [keep, ...rest] = l.sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    for (const o of rest) {
      const p = z.path(o.id);
      if (!p || !keep || o.state === "ARCHIVE") continue;
      const moved: Draft[] = z.model.members(o.id).map((m) => ({ type: "PLACE", obj: m.id, args: { to: keep.state === "MEMBER" ? keep.container : keep.id } }));
      const r = await z.engine.issue([...moved, { type: "DISCARD", obj: o.id, args: {} }]);
      if (!r.ok) continue;
      await z.host.editFm(p, (fm) => writeInto(fm, {}, { now: stem(p), stem: stem(p) }));
      z.addConflict({ key: `folder-note:${o.id}`, kind: "folder-note", obj: keep.id, path: p });
    }
    z.scan();
  }
}
/** 置かれた場所に従って、新しいノートを登録する（§10.3） */
async function registerNew(z: Zones): Promise<void> {
  const drafts: Draft[] = [];
  const unwritten: string[] = [];
  for (const f of z.host.list()) {
    if (f.folder || extname(f.path) !== "md" || z.objAt(f.path) || !z.host.indexed(f.path)) continue;
    if (isUuid(z.host.fm(f.path)?.[K.id])) continue;
    const box = z.containerAt(f.path);
    if (box === undefined || (box === null && !z.settings.setupDone)) continue;
    if (z.host.now() - f.ctime < WAIT.settle) continue;
    if (box?.state === "ARCHIVE") {
      z.addConflict({ key: `added:${f.path}`, kind: "frozen-added", obj: box.id, path: f.path });
      continue;
    }
    if (box && box.discarded_at !== null) continue;
    if (!(await z.readable(f.path))) continue;
    const reg = await z.registerNote(f.path, box ? (box.state === "MEMBER" ? box.container : box.id) : null);
    if (reg.drafts.length) drafts.push(...reg.drafts);
    // 登録は済んでいるのに、識別子を書き終えていない
    else unwritten.push(reg.id);
  }
  await z.projectAll(unwritten);
  for (let i = 0; i < drafts.length; i += 200) await z.issue(drafts.slice(i, i + 200));
}
async function findMissing(z: Zones, since: Since): Promise<void> {
  const quiet: string[] = [];
  const last = z.lastPaths();
  const report = (o: Obj): void => z.addConflict({ key: `missing:${o.id}`, kind: o.state === "ARCHIVE" ? "frozen-gone" : "missing", obj: o.id });
  for (const o of z.model.live()) {
    if (z.path(o.id)) continue;
    if (since.age(o.id) < WAIT.arrival) continue;
    const op = z.engine.op(o.last_op);
    const born = op?.type === "CREATE" && op.args.by === "register" ? op.args.path : ["INBOX", "MEMBER"].includes(o.state) ? o.file : null;
    const was = last[o.id] ?? born;
    // 後から管理外にしただけで、ファイルはある
    if (was && z.scope(was, false).at === "unmanaged") continue;
    if (born === null) report(o);
    // 2台が別々に登録して選ばれなかった方か、この端末にあったのに消えたもの。一度も届いていないものは、捨てずに待つ
    else if (last[o.id] !== undefined || z.ids.has(born)) quiet.push(o.id);
  }
  // 半分より多くが一度に消えたなら、消したのではなく、読めなくなっているおそれがある
  if (quiet.length > 10 && quiet.length > z.paths.size) return quiet.forEach((id) => report(z.model.get(id) as Obj));
  if (quiet.length) await z.engine.issue(quiet.map((obj) => ({ type: "DISCARD", obj, args: {} })));
}

// ---- 競合受信箱からの操作 ----
export type ConflictAction = "reissue" | "restore-place" | "accept-place" | "recover" | "to-unsorted" | "delete" | "import" | "dismiss" | "discard";
export function actionsFor(c: Conflict): ConflictAction[] {
  switch (c.kind) {
    case "rejected":
    case "late": return ["reissue", "dismiss"];
    case "place": return c.reason === "FROZEN" ? ["restore-place", "dismiss"] : ["restore-place", "accept-place", "dismiss"];
    case "frozen-gone": return ["recover", "dismiss"];
    case "frozen-added": return ["to-unsorted", "dismiss"];
    case "purged-file": return ["delete", "import"];
    case "duplicate": return ["delete", "dismiss"];
    case "folder-lost":
    case "missing": return ["discard", "dismiss"];
    default: return ["dismiss"];
  }
}
export async function act(z: Zones, c: Conflict, a: ConflictAction): Promise<Outcome> {
  const ok: Outcome = { ok: true };
  const bad = (code: string): Outcome => ({ ok: false, reason: { code } });
  const o = z.model.get(c.obj);
  if (a === "dismiss") return z.dismiss(c), ok;
  if (a === "reissue") {
    const op = z.engine.op(c.key) ?? z.engine.late.find((x) => x.id === c.key);
    if (!op) return bad("NO_OBJECT");
    const r = await z.issue([{ type: op.type, obj: op.obj, args: op.args } as Draft]);
    if (!r.ok) return { ok: false, reason: reasonOf(r.rejection) };
    return z.dismiss(c), ok;
  }
  if (a === "discard" && o) {
    const r = await z.engine.issue([{ type: "DISCARD", obj: o.id, args: {} }]);
    if (!r.ok) return { ok: false, reason: reasonOf(r.rejection) };
    return z.clearConflict(c.key), ok;
  }
  if (a === "accept-place" && o) return (await settlePlaces(z, [o.id])) ? (z.clearConflict(c.key), ok) : bad("PLACE_MISMATCH");
  if (a === "restore-place" && o) {
    const from = z.place(o);
    const box = z.model.get(o.container);
    const dir = box ? z.place(box) : z.looseDir();
    if (!from || dir === null) return bad("MISSING_FILE");
    await z.move(from, z.freshFor(dir, from, o.kind === "FOLDER"));
    return z.clearConflict(c.key), ok;
  }
  if (a === "recover" && o) {
    const cur = z.path(o.id);
    const m = o.frozen_hash ? await z.manifest(o.frozen_hash) : null;
    if (!m) return bad("CAS_NOT_OK");
    const box = z.model.get(o.container);
    const dir = box ? z.place(box) : null;
    const home = dir && !isInside(m.path, dir) ? `${dir}/${m.path.slice(m.path.lastIndexOf("/") + 1)}` : m.path;
    if (cur) {
      if (z.host.entry(home)) return bad("ALREADY_THERE");
      await z.move(cur, home);
    } else if (!(await recover(z, o, home))) return bad("CAS_NOT_OK");
    return z.clearConflict(c.key), ok;
  }
  if (!c.path || !z.host.entry(c.path)) return z.clearConflict(c.key), ok;
  if (a === "to-unsorted") {
    await z.move(c.path, z.freshFor(z.looseDir(), c.path, false));
    return z.clearConflict(c.key), ok;
  }
  if (a === "delete") {
    await z.host.trash(c.path);
    z.scan();
    return z.clearConflict(c.key), ok;
  }
  if (a === "import") {
    // 識別子を外せば、次の照合が新しいノートとして登録する
    await z.host.editFm(c.path, (fm) => writeInto(fm, {}, { now: stem(c.path ?? ""), stem: stem(c.path ?? "") }));
    z.scan();
    const reg = await z.registerNote(c.path, z.containerAt(c.path)?.id ?? null);
    const r = await z.issue(reg.drafts);
    return r.ok ? (z.clearConflict(c.key), ok) : { ok: false, reason: reasonOf(r.rejection) };
  }
  return bad("INVALID");
}
export { splitNote };
