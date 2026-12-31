import { Cas, type Manifest } from "../core/cas";
import { Engine, type ChangeEvent, type Draft, type IssueResult } from "../core/engine";
import type { LocalStore, StoreIO } from "../core/io";
import { fileTitle, isNote } from "../core/files";
import { Model } from "../core/model";
import { listOf, splitNote, tagsOf, userFm, type Fm } from "../core/note";
import { basename, dirname, extname, isInside, join, slugify, stem, uniquePath } from "../core/paths";
import { K, keepTimes, project, writeInto, type LinkCodec, type StubInfo } from "../core/projection";
import { Rejection } from "../core/reducer";
import { folderNotePath, placement, type Placement } from "../core/scope";
import type { LoggedOp, Obj, OpenState, ProjectAttrs, ZoneState } from "../core/types";
import { canonical, derivedId, hash, isUuid, Mutex, utf8 } from "../core/util";
import type { FileEntry, Host } from "./host";
import type { Settings } from "./settings";
import { canDue, recordOf } from "./subfolders";

/** 先頭のプロパティが読めないノート。識別子を書けないので、登録も凍結もしない */
export const BAD_YAML = "BAD_YAML";
const SEEN_PATHS = "lastPaths";
const FILES = "files";
const PENDING = 10 * 60_000;
/** この端末で見たファイルの場所（p）と、そのときの記録上の場所（was）・大きさ・更新時刻 */
interface Known { p: string; was: string; s: number; m: number }
/** 画面とサービスで共通に扱う、一覧の1項目 */
export interface Item {
  key: string;
  path: string;
  name: string;
  folder: boolean;
  md: boolean;
  obj: Obj | null;
  /** 属するゾーンの状態 */
  state: ZoneState;
  /** 最上位フォルダかばらのノート・ファイル（分類の単位） */
  root: boolean;
  /** 所属する最上位フォルダのパス（自分が最上位なら自分） */
  top: string | null;
  ctime: number;
  mtime: number;
  size: number;
  /** 参照関係があるために見せている項目 */
  ref?: { from: string; rel: "DEPENDS_ON" | "GOVERNED_BY" };
  /** 操作は届いたが、ファイルがまだ無い */
  missing?: boolean;
  /** サブフォルダに付けた期限 */
  due?: number;
}
/** 競合受信箱の1件 */
export interface Conflict {
  key: string;
  kind: "rejected" | "unarrived" | "missing" | "quarantine" | "frozen-added" | "frozen-gone" | "purged-file" | "place" | "corrupt" | "edit" | "folder-note" | "late" | "duplicate" | "folder-lost";
  at: number;
  obj?: string;
  path?: string;
  reason?: string;
  data?: Record<string, unknown>;
}
export interface UndoEntry { label: string; count: number; run: () => Promise<boolean> }
export interface Env {
  host: Host;
  io: StoreIO;
  /** 失うと困る小さな値（デバイス ID など）。書いたら直ちに残る */
  local: LocalStore;
  /** 大きめの派生値。消えても作り直せる */
  bulk: LocalStore;
  settings: Settings;
  readme?: string;
  random?: (n: number) => Uint8Array;
}
export type Notice = { kind: "rejected"; op: LoggedOp; reason: string } | { kind: "text"; key: string; args?: Record<string, string | number> };

/** 状態とファイルをつなぐ中心。画面から何かを変える経路はすべてここを通る（§13.14） */
export class Zones {
  readonly engine: Engine;
  readonly model: Model;
  readonly cas: Cas;
  readonly host: Host;
  settings: Settings;
  /** obj_id → ファイル（フォルダはフォルダノート）。走査で作る端末ローカルの値 */
  readonly paths = new Map<string, string>();
  readonly ids = new Map<string, string>();
  readonly duplicates = new Map<string, string[]>();
  /** 対応は決めたが、識別子をまだファイルに書き終えていないもの。途中の走査で忘れないように */
  private readonly pending = new Map<string, { path: string; at: number }>();
  /** フォルダのパス → 直下の項目 */
  readonly children = new Map<string, FileEntry[]>();
  readonly undo: UndoEntry[] = [];
  /** 自分が動かしている最中のパス。照合が割り込んで別の操作を出さないように */
  busy = 0;
  readonly manifests = new Map<string, Manifest | null>();
  /** 索引が新しくなったパス。照合がファイルだけ新しく索引の古い一瞬に当たっても、編集を見落とさないため */
  readonly recheck = new Set<string>();
  /** 投影で最後に書いた写し。古い写しに手の編集が混じっているかを見分ける */
  readonly written = new Map<string, { rev: string; view: string }>();
  private readonly projecting = new Mutex();
  private listeners = new Set<() => void>();
  notify: (n: Notice) => void = () => undefined;
  /** 設定を変えたとき。まとめて保存する */
  saveSoon: () => void = () => undefined;
  /** 他端末の操作の投影は、.md が同期で届くのを少し待つ */
  remoteDelay = 60_000;
  readonly pendingRemote = new Map<string, number>();
  onRejected: (e: ChangeEvent) => void = () => undefined;

  constructor(readonly env: Env) {
    this.host = env.host;
    this.settings = env.settings;
    this.engine = new Engine({ io: env.io, local: env.local, now: () => env.host.now(), readme: env.readme, random: env.random });
    this.model = new Model(() => this.engine.db);
    this.cas = new Cas(env.io);
  }
  async open(): Promise<void> {
    this.engine.onChange = (e) => this.changed(e);
    await this.engine.open();
    this.model.refresh(null);
    this.scan();
  }
  private changed(e: ChangeEvent): void {
    this.model.refresh(e.all ? null : e.ids);
    if (!e.local) for (const id of e.ids) this.pendingRemote.set(id, this.host.now() + this.remoteDelay);
    for (const r of e.rejected) if (!this.sameResult(r.op)) this.notify({ kind: "rejected", op: r.op, reason: r.rejection.reason });
    this.emit();
  }
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(): void {
    for (const f of this.listeners) f();
  }

  // ---- 場所 ----
  scope(path: string, folder: boolean): Placement {
    return placement(path, folder, { transparent: this.settings.transparent, unmanaged: this.settings.unmanaged, configDir: this.host.configDir });
  }
  /** ファイルを走査して、識別子とパスの対応を作り直す */
  scan(): void {
    const before = new Map(this.paths);
    this.paths.clear();
    this.ids.clear();
    this.children.clear();
    this.duplicates.clear();
    const seen = new Map<string, string[]>();
    for (const f of this.host.list()) {
      const dir = dirname(f.path);
      const l = this.children.get(dir);
      if (l) l.push(f);
      else this.children.set(dir, [f]);
      if (f.folder || extname(f.path) !== "md" || this.scope(f.path, false).at === "unmanaged") continue;
      const id = this.host.fm(f.path)?.[K.id];
      if (!isUuid(id)) continue;
      const d = seen.get(id);
      if (d) d.push(f.path);
      else seen.set(id, [f.path]);
    }
    for (const [id, ps] of seen) {
      const chosen = ps.length > 1 ? this.original(id, ps, before.get(id) ?? this.lastPaths()[id]) : (ps[0] ?? "");
      if (ps.length > 1) this.duplicates.set(id, ps.filter((p) => p !== chosen));
      this.pending.delete(id);
      this.map(id, chosen);
    }
    this.mapFiles();
    for (const [id, p] of [...this.pending]) {
      const own = this.host.fm(p.path)?.[K.id];
      const alive = !!this.model.get(id) || this.host.now() - p.at < PENDING;
      if (alive && this.host.entry(p.path) && !this.ids.has(p.path) && !isUuid(own)) this.map(id, p.path);
      else this.pending.delete(id);
    }
  }
  private known(): Record<string, Known> {
    return this.env.bulk.get<Record<string, Known>>(FILES) ?? {};
  }
  private stamp(p: string, was: string): Known {
    const e = this.host.entry(p);
    return { p, was, s: e?.size ?? 0, m: e?.mtime ?? 0 };
  }
  /** ノート以外のファイルを、記録された場所と結び付ける。名前が外で変わったものは、大きさと更新時刻で見つける */
  private mapFiles(): void {
    const old = this.known();
    const next: Record<string, Known> = {};
    const lost: [string, Known][] = [];
    const here = (p: string): boolean => {
      const e = this.host.entry(p);
      return !!e && !e.folder && !isNote(p) && !this.ids.has(p) && this.scope(p, false).at !== "unmanaged";
    };
    const objs = [...this.model.objs.values()].filter((o) => o.file !== null).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    for (const o of objs) {
      const file = o.file ?? "";
      const k = old[o.id];
      if (k?.was === file && here(k.p)) {
        this.map(o.id, k.p);
        next[o.id] = this.stamp(k.p, file);
      } else if (here(file)) {
        this.map(o.id, file);
        next[o.id] = this.stamp(file, file);
      } else if (k) {
        // 名前を変えた操作だけが先に届いた。was が古いままなので、元の場所を記録し直すことはない
        if (k.was !== file && here(k.p)) this.map(o.id, k.p);
        else lost.push([o.id, k]);
        next[o.id] = k;
      }
    }
    // 完全に削除する操作で記録は空になるが、実際に消すまでは場所が要る
    const purging = new Set((this.env.bulk.get<{ ids: string[] }[]>("purges") ?? []).flatMap((p) => p.ids));
    for (const id of purging) {
      const k = old[id];
      if (!k || next[id]) continue;
      next[id] = k;
      const now = this.stamp(k.p, k.was);
      if (here(k.p) && now.s === k.s && now.m === k.m) this.map(id, k.p);
    }
    if (lost.length) {
      const loose = [...this.children.values()].flat().filter((f) => !f.folder && f.mtime > 0 && here(f.path));
      const like = (k: Known): FileEntry[] => loose.filter((f) => f.size === k.s && f.mtime === k.m && extname(f.path) === extname(k.p));
      for (const [id, k] of lost) {
        const [f, more] = like(k);
        // 見分けが付かないときは、取り違えるより「見つからない」とする
        if (!f || more || lost.some(([x, o]) => x !== id && o.s === k.s && o.m === k.m)) continue;
        const o = this.model.get(id);
        this.map(id, f.path);
        next[id] = this.stamp(f.path, o?.file ?? k.was);
      }
    }
    if (canonical(next) !== canonical(old)) this.env.bulk.set(FILES, next);
  }
  /** ほかの画面でファイルやフォルダの名前が変わった */
  renamed(from: string, to: string): void {
    for (const [id, p] of [...this.paths]) if (!isNote(p) && isInside(p, from)) this.locate(id, to + p.slice(from.length));
  }
  /** 動いたファイルの場所を記録する。凍結中とゴミ箱の中のものは、戻してから */
  async recordFiles(): Promise<void> {
    const known = this.known();
    for (const o of [...this.model.objs.values()]) {
      const p = this.path(o.id);
      if (o.file === null || !p || p === o.file || known[o.id]?.p !== p || known[o.id]?.was !== o.file) continue;
      if (o.effective === "ARCHIVE" || o.discarded_at !== null) continue;
      await this.issue([{ type: "SET_ATTR", obj: o.id, args: { title: fileTitle(p) } }]);
    }
  }
  /** この端末で最後に見た場所。一度もファイルが届いていないものと、消えたものを見分ける */
  lastPaths(): Record<string, string> {
    return this.env.bulk.get<Record<string, string>>(SEEN_PATHS) ?? {};
  }
  keepPaths(): void {
    const old = this.lastPaths();
    const now: Record<string, string> = {};
    for (const id of Object.keys(old)) if (this.model.get(id)?.purged_at === null) now[id] = old[id] ?? "";
    for (const [id, p] of this.paths) if (this.model.get(id)) now[id] = p;
    const keys = Object.keys(now);
    if (keys.length !== Object.keys(old).length || keys.some((k) => now[k] !== old[k])) this.env.bulk.set(SEEN_PATHS, now);
  }
  /** 同じ識別子のファイルが2つあるときの正：この端末で見ていた場所、作成時のパスに近い方、名前の短い方、文字列順（§10.3） */
  private original(id: string, ps: string[], known?: string): string {
    if (known !== undefined && ps.includes(known)) return known;
    const born = this.engine.ops.find((o) => o.type === "CREATE" && o.obj === id);
    const at = born?.type === "CREATE" ? born.args.path : "";
    const score = (p: string): number => (p === at ? 0 : dirname(p) === dirname(at) ? 1 : 2);
    return [...ps].sort((a, b) => score(a) - score(b) || a.length - b.length || (a < b ? -1 : 1))[0] ?? "";
  }
  locate(id: string, path: string): void {
    const file = isNote(path) ? null : (this.model.get(id)?.file ?? null);
    if (file === null) this.pending.set(id, { path, at: this.host.now() });
    else this.env.bulk.set(FILES, { ...this.known(), [id]: this.stamp(path, file) });
    this.map(id, path);
  }
  /** 登録を取りやめたとき */
  forget(id: string): void {
    this.pending.delete(id);
    const p = this.paths.get(id);
    this.paths.delete(id);
    if (p) this.ids.delete(p);
  }
  private map(id: string, path: string): void {
    const old = this.paths.get(id);
    if (old) this.ids.delete(old);
    this.paths.set(id, path);
    this.ids.set(path, id);
  }
  path(id: string): string | null {
    return this.paths.get(id) ?? null;
  }
  /** フォルダなら実際のフォルダ、ノートならファイル */
  place(o: Obj): string | null {
    const p = this.path(o.id);
    if (p === null || o.kind !== "FOLDER") return p;
    // フォルダノートだけが外へ出されていたら、Vault の直下などを「このフォルダ」と取り違えない
    const dir = dirname(p);
    return dir && this.scope(dir, true).at === "top" ? dir : null;
  }
  objAt(path: string): Obj | null {
    return this.model.get(this.ids.get(path)) ?? null;
  }
  /** フォルダの直下にあるフォルダノートのオブジェクト */
  folderObj(folder: string): Obj | null {
    const own = this.objAt(folderNotePath(folder));
    if (own?.kind === "FOLDER") return own;
    for (const f of this.children.get(folder) ?? []) {
      const o = f.folder ? null : this.objAt(f.path);
      if (o?.kind === "FOLDER") return o;
    }
    return null;
  }
  /** ファイルの場所から求めた所属（登録済みの最上位フォルダ）。undefined は未登録か管理外のフォルダの中 */
  containerAt(path: string, self?: string): Obj | null | undefined {
    const p = this.scope(path, false);
    if (p.at === "unmanaged") return undefined;
    if (p.at !== "top") return null;
    const f = this.folderObj(p.top);
    if (f && f.id === self) return null;
    return f ?? undefined;
  }
  filesUnder(folder: string): FileEntry[] {
    // 空のパスは「まだ届いていないフォルダ」。Vault 全体と取り違えない
    if (!folder) return [];
    const out: FileEntry[] = [];
    const walk = (d: string): void => {
      for (const f of this.children.get(d) ?? []) {
        if (f.folder) walk(f.path);
        else if (this.scope(f.path, false).at !== "unmanaged") out.push(f);
      }
    };
    walk(folder);
    return out;
  }
  item(f: FileEntry): Item | null {
    const at = this.scope(f.path, f.folder);
    if (at.at === "unmanaged" || at.at === "transparent") return null;
    const md = !f.folder && extname(f.path) === "md";
    const obj = f.folder ? this.folderObj(f.path) : this.objAt(f.path);
    // フォルダノートは独立した項目ではなく、フォルダの一部として扱う
    if (!f.folder && obj?.kind === "FOLDER") return null;
    const top = at.at === "top" ? at.top : null;
    const root = at.at === "loose" || (f.folder && at.at === "top" && at.sub === "");
    const owner = root ? obj : top ? this.folderObj(top) : null;
    const state = owner && owner.state !== "MEMBER" ? (owner.state) : "INBOX";
    const it: Item = {
      key: f.path, path: f.path, name: (md || f.folder ? obj?.title : "") || (md ? stem(f.path) : basename(f.path)), folder: f.folder, md, obj, state, root, top,
      ctime: f.ctime, mtime: f.mtime, size: f.size,
    };
    const due = f.folder && !root ? recordOf(this.settings, f.path)?.[1].due : undefined;
    if (due !== undefined && canDue(this, it)) it.due = due;
    return it;
  }
  itemAt(path: string): Item | null {
    const own = this.objAt(path);
    const e = this.host.entry(own?.kind === "FOLDER" ? (this.place(own) ?? path) : path);
    return e ? this.item(e) : null;
  }
  itemOf(o: Obj): Item {
    const p = this.place(o);
    const it = p === null ? null : this.itemAt(p);
    return it ?? { key: `obj:${o.id}`, path: "", name: o.title, folder: o.kind === "FOLDER", md: o.kind === "NOTE" && o.file === null, obj: o, state: o.effective, root: o.state !== "MEMBER", top: null, ctime: o.created_at, mtime: 0, size: 0, missing: true };
  }
  tags(it: Item): string[] {
    const p = it.folder ? (it.obj ? this.path(it.obj.id) : null) : it.md ? it.path : null;
    return p ? [...new Set([...tagsOf(this.host.fm(p)?.tags), ...this.host.bodyTags(p)])] : [];
  }

  // ---- 発行と投影 ----
  /** 登録や検査をまとめて通し、適用できたら写しを書く。棄却なら何も変えない */
  async issue(drafts: Draft[]): Promise<IssueResult> {
    if (this.settings.paused) return { ok: false, rejection: new Rejection("PAUSED"), index: 0 };
    const r = await this.engine.issue(drafts);
    if (r.ok) await this.projectAll(new Set(drafts.flatMap((d) => (d.type === "ACK" || d.type === "EDIT_SUMMARY" ? [] : [d.obj ?? "", ...this.touched(d)]))));
    return r;
  }
  private touched(d: Draft): string[] {
    const o = this.model.get(d.obj);
    if (!o) return [];
    const near = [...this.model.sources(o.id, "GOVERNED_BY"), ...this.model.sources(o.id, "DEPENDS_ON")].map((x) => x.id);
    return o.kind === "FOLDER" ? [...this.model.members(o.id, true).map((m) => m.id), ...near] : near;
  }
  check(drafts: Draft[]): Rejection | null {
    if (this.settings.paused) return new Rejection("PAUSED");
    return this.engine.check(drafts)?.rejection ?? null;
  }
  codec(source: string): LinkCodec {
    return {
      toLink: (id) => {
        const p = this.path(id);
        return p ? `[[${this.host.linkText(p, source)}]]` : null;
      },
      fromLink: (l) => {
        const text = /^\s*\[\[([^\]|#]*)[^\]]*\]\]\s*$/.exec(l)?.[1] ?? l;
        const p = this.host.resolve(text, source);
        return p ? (this.ids.get(p) ?? null) : null;
      },
    };
  }
  viewOf(o: Obj, path: string): Fm {
    return project(o, this.model, this.codec(path), o.stub ? this.stubInfo(o, path) : undefined);
  }
  private stubInfo(o: Obj, path: string): StubInfo {
    return { body: o.frozen_hash ?? "", links: listOf(this.host.fm(path)?.[K.links]) };
  }
  /** DB の今の状態をそのまま書き出す。何度やり直しても結果は同じ（§4.4 の 5） */
  async projectOne(id: string): Promise<boolean> {
    const o = this.model.get(id);
    const path = this.path(id);
    if (!o || !path || !isNote(path) || o.purged_at !== null || !this.host.entry(path)) return false;
    const cur = this.host.fm(path) ?? {};
    const view = keepTimes(this.viewOf(o, path), cur);
    const had: unknown = cur[K.title];
    const old = typeof had === "string" ? had : undefined;
    // 凍結中の aliases は凍結した内容の一部。足すと、改変と見分けられなくなる
    const title = o.state === "ARCHIVE" ? null : { now: o.title, before: old, stem: o.kind === "FOLDER" ? basename(dirname(path)) : stem(path) };
    this.written.set(id, { rev: o.last_op, view: canonical(view) });
    const probe = { ...cur };
    writeInto(probe, view, title);
    if (canonical(probe) === canonical(cur)) return false;
    await this.host.editFm(path, (fm) => writeInto(fm, view, title));
    return true;
  }
  async projectAll(ids: Iterable<string>): Promise<void> {
    await this.projecting.run(async () => {
      for (const id of ids) {
        this.pendingRemote.delete(id);
        try {
          await this.projectOne(id);
        } catch {
          // 書けなかった写しは、次の照合でもう一度書く
          this.pendingRemote.set(id, this.host.now() + this.remoteDelay);
        }
      }
    });
  }

  // ---- 登録 ----
  async bodyHash(path: string): Promise<string> {
    return hash(splitNote(await this.host.read(path)).body);
  }
  /** 先頭のプロパティが、読める形になっているか */
  async readable(path: string): Promise<boolean> {
    if (!isNote(path)) return true;
    const y = splitNote(await this.host.read(path)).yaml;
    return y === null || this.host.parseYaml(y) !== null;
  }
  /** どの端末が付けても同じ識別子（§10.3） */
  private deriveRegister(path: string, body: string, folder = false): string {
    return derivedId("register", [path.normalize("NFC"), body], (id) => {
      const o = this.model.get(id);
      if (!o) return false;
      const at = this.paths.get(id);
      if (o.purged_at !== null || (at !== undefined && at !== path && !(folder && this.place(o) === path))) return true;
      // 捨てた後で同じ場所に作り直したものは、別のもの
      return at === undefined && (o.discarded_at !== null || (folder && o.state === "ARCHIVE"));
    });
  }
  /** 登録の操作を作る。container はその場所の最上位フォルダ */
  async registerNote(path: string, container: string | null, state: OpenState = "INBOX"): Promise<{ id: string; drafts: Draft[] }> {
    const known = this.objAt(path);
    if (known) return { id: known.id, drafts: [] };
    if (!(await this.readable(path))) throw new Rejection(BAD_YAML);
    const note = isNote(path);
    // 大きなファイルを読まずに済むよう、中身の代わりに大きさを使う
    const id = this.deriveRegister(path, note ? await this.bodyHash(path) : `size:${this.host.entry(path)?.size ?? 0}`);
    this.locate(id, path);
    if (this.model.get(id)) return { id, drafts: [] };
    const title = note ? this.titleFor(path) : fileTitle(path);
    return { id, drafts: [{ type: "CREATE", obj: id, args: { kind: "NOTE", state, title, path, by: "register", ...(container ? { container } : {}) } }] };
  }
  private titleFor(path: string): string {
    const t = this.host.fm(path)?.[K.title];
    return typeof t === "string" && t.trim() ? t : stem(path);
  }
  /** フォルダノートを用意し、中のノートと一緒に登録する操作を作る（§2.5） */
  async registerFolder(folder: string, state: OpenState = "INBOX", attrs: ProjectAttrs = {}): Promise<{ id: string; drafts: Draft[] }> {
    const known = this.folderObj(folder);
    if (known) return { id: known.id, drafts: [] };
    const id = this.deriveRegister(folder, hash(""), true);
    let note = folderNotePath(folder);
    if (this.objAt(note)) note = this.freshPath(folder, basename(folder), "md");
    if (!this.host.entry(note)) await this.host.write(note, utf8(""));
    this.locate(id, note);
    const drafts: Draft[] = [];
    if (!this.model.get(id)) drafts.push({ type: "CREATE", obj: id, args: { kind: "FOLDER", state, title: basename(folder), path: folder, by: "register", ...attrs } });
    drafts.push(...(await this.registerContents(folder, id, note)));
    return { id, drafts };
  }
  async registerContents(folder: string, id: string, note: string): Promise<Draft[]> {
    const drafts: Draft[] = [];
    for (const f of this.filesUnder(folder)) {
      const o = this.objAt(f.path);
      // ノート以外のファイルは、それだけで分類したことがあるものだけを配下に数える
      if (f.path === note || (isNote(f.path) ? !this.host.indexed(f.path) : !o)) continue;
      if (o) {
        if (o.container !== id && o.discarded_at === null && o.state !== "ARCHIVE") drafts.push({ type: "PLACE", obj: o.id, args: { to: id } });
      } else if (!isUuid(this.host.fm(f.path)?.[K.id]) && (await this.readable(f.path))) drafts.push(...(await this.registerNote(f.path, id)).drafts);
    }
    return drafts;
  }
  /** 新しいファイルの置き場所。衝突は大文字小文字を同一視して避ける */
  freshPath(dir: string, title: string, ext: string, self?: string): string {
    return uniquePath(dir, slugify(title), ext, this.taken(dir, self));
  }
  private taken(dir: string, self?: string): (lower: string) => boolean {
    const lower = new Set((this.children.get(dir) ?? []).filter((f) => f.path !== self).map((f) => f.path.toLowerCase()));
    return (p) => lower.has(p) || (p !== self?.toLowerCase() && !!this.host.entry(p));
  }
  /** 今あるファイルを動かす先。名前は変えず、ぶつかるときだけ番号を付ける */
  freshFor(dir: string, from: string, folder: boolean): string {
    const name = basename(from);
    const dot = folder ? -1 : name.lastIndexOf(".");
    const [a, b] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    const taken = this.taken(dir);
    for (let n = 1; ; n++) {
      const p = join(dir, `${a}${n > 1 ? `-${n}` : ""}${b}`);
      if (!taken(p.toLowerCase())) return p;
    }
  }
  looseDir(): string {
    const d = this.settings.looseFolder;
    return d && this.host.entry(d)?.folder ? d : "";
  }

  // ---- 内容 ----
  /** 先頭のプロパティが読めなければ、全体を本文として返す。読めない部分を捨てないように */
  async contentOf(path: string): Promise<{ fm: Fm; body: Uint8Array; broken: boolean }> {
    const raw = await this.host.read(path);
    if (!isNote(path)) return { fm: {}, body: raw, broken: false };
    const n = splitNote(raw);
    const fm = n.yaml === null ? {} : this.host.parseYaml(n.yaml);
    return fm ? { fm: userFm(fm), body: n.body, broken: false } : { fm: {}, body: raw, broken: true };
  }
  async manifest(h: string): Promise<Manifest | null> {
    const c = this.manifests.get(h);
    if (c) return c;
    const m = await this.cas.getManifest(h);
    if (m) this.manifests.set(h, m);
    return m;
  }

  // ---- 競合受信箱 ----
  conflictMap(): Record<string, Conflict> {
    return this.env.bulk.get<Record<string, Conflict>>("conflicts") ?? {};
  }
  addConflict(c: Omit<Conflict, "at"> & { at?: number }): void {
    const all = this.conflictMap();
    if (all[c.key]) return;
    all[c.key] = { at: this.host.now(), ...c };
    this.env.bulk.set("conflicts", all);
    this.emit();
  }
  clearConflict(key: string): void {
    const all = this.conflictMap();
    if (!all[key]) return;
    delete all[key];
    this.env.bulk.set("conflicts", all);
    this.emit();
  }
  /** 利用者に見せる一覧。棄却は表から、それ以外は端末の記録から */
  conflicts(): Conflict[] {
    const hidden = new Set(this.env.bulk.get<string[]>("dismissed") ?? []);
    const out = Object.values(this.conflictMap());
    for (const r of this.engine.db.all<{ op_id: string; reason: string }>("SELECT op_id, reason FROM rejected_ops")) {
      if (hidden.has(r.op_id) || ["EXISTS", "EDIT_DISCARDED", "ALREADY_PURGED", "EDGE_EXISTS", "ALREADY_RETIRED"].includes(r.reason)) continue;
      const op = this.engine.op(r.op_id);
      if (op && (op.type === "ACK" || op.type === "EDIT_SUMMARY" || op.type === "JOIN_DEVICE")) continue;
      // 2台が同じ分類をした。負けた側の結果も同じなので、知らせることがない
      if (op && this.sameResult(op)) continue;
      out.push({ key: r.op_id, kind: "rejected", at: Number(r.op_id.slice(0, 13)), obj: op?.obj, reason: r.reason });
    }
    for (const o of this.engine.late) if (!hidden.has(o.id)) out.push({ key: o.id, kind: "late", at: Number(o.id.slice(0, 13)), obj: o.obj });
    return out.sort((a, b) => b.at - a.at);
  }
  private sameResult(op: LoggedOp): boolean {
    return op.type === "TRANSITION" && this.model.get(op.obj)?.state === op.args.to;
  }
  dismiss(c: Conflict): void {
    if (c.kind !== "rejected" && c.kind !== "late") return this.clearConflict(c.key);
    this.env.bulk.set("dismissed", [...(this.env.bulk.get<string[]>("dismissed") ?? []), c.key]);
    this.emit();
  }

  // ---- 取り消し（§13.7） ----
  pushUndo(label: string, count: number, run: () => Promise<boolean>): void {
    this.undo.push({ label, count, run });
    if (this.undo.length > 20) this.undo.shift();
  }
  async undoLast(): Promise<UndoEntry | null> {
    const u = this.undo.pop();
    if (!u) return null;
    return (await u.run()) ? u : null;
  }
  /** フォルダの名前がほかの画面で変わったら、同じ名前だったタイトルも合わせる */
  async followTitle(from: string, to: string): Promise<void> {
    const o = this.folderObj(to);
    const [was, now] = [basename(from), basename(to)];
    if (o && was !== now && o.title === was && o.state !== "ARCHIVE" && o.discarded_at === null) await this.issue([{ type: "SET_ATTR", obj: o.id, args: { title: now } }]);
  }
  /** ファイルを動かし、場所の対応も同時に直す */
  async move(from: string, to: string): Promise<void> {
    this.busy++;
    try {
      await this.host.rename(from, to);
      for (const [id, p] of [...this.paths]) if (isInside(p, from)) this.locate(id, to + p.slice(from.length));
      this.scan();
    } finally {
      this.busy--;
    }
    await this.recordFiles();
  }
}
