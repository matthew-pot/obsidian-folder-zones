import { Notice, Platform, TFile, type App, type WorkspaceLeaf } from "obsidian";
import { isoDay } from "../core/dates";
import { tagsOf } from "../core/note";
import { basename, dirname, extname, isInside } from "../core/paths";
import { STATE_ZONE, ZONES, type Obj, type Zone } from "../core/types";
import { ZONE_NAME, hasKey, listed, reason, t, type Key } from "../i18n";
import type { Searcher } from "../search/searcher";
import { forkArchive, freezeScope, pinnedBy, purge } from "../service/archive";
import {
  blockers, create, discardAnyway, ensure, notesOf, plan, rename, restore, run, setAttrs, setTags, tagNotes, trashRoots, unsortAnyway,
  type GateInput, type Mode, type NewNote, type Outcome, type Plan, type Reason, type Target,
} from "../service/moves";
import { swapped, zoneOrder, type Order, type Settings } from "../service/settings";
import type { Item, Zones } from "../service/zones";
import { nameOf } from "./cells";
import { Contexts } from "./editor";
import { askText, choose, chooseWith, GateModal, gateFor, pick, pickTag, type Option } from "./modals";
import { carried, groupLoc, reordered, rootsByZone, row, viewOf, type Loc, type Row } from "./places";

export const HOME = "folder-zones-home";
export const WINDOW = "folder-zones-window";
export const PANEL = "folder-zones-panel";
export const TREE = "folder-zones-tree";
export const ARCHIVE = "folder-zones-archive";
export const MIME = "application/x-folder-zones+json";

/** 項目を並べる画面が、選択と操作のために見せる口 */
export interface Pane { readonly id: string; loc(): Loc | null; focusKey(key: string): void }
export interface Drag { rows: Row[]; loc: Loc | null; pane: Pane | null }
export interface Verdict { plans: Plan[]; ok: boolean; text: string }
export interface Shell {
  app: App;
  z: Zones;
  search: Searcher;
  saveSettings(): Promise<void>;
  openSettings(): void;
  /** closed は、取り込みの画面を閉じた後に呼ぶ */
  openSetup(closed?: () => void): void;
}
const FREEZE_ASK = 50;

/** 画面から何かを変える経路は、すべてここを通る */
export class Ctl {
  selected: { pane: Pane | null; rows: Row[] } = { pane: null, rows: [] };
  private own: Drag | null = null;
  /** 位置を変えるためにつかんでいるゾーン */
  zone: Zone | null = null;
  /** Obsidian のファイル一覧などから始まったドラッグ。相手の入れ物が変わるまで同じものを使う */
  private outer: { source: object; drag: Drag | null } | null = null;
  clip: { mode: Mode; rows: Row[]; loc: Loc | null } | null = null;
  /** 画面のどこかを読み上げる領域 */
  private announcer: HTMLElement | null = null;
  /** 共有 Resource を、どの Project から開いたか */
  readonly contexts = new Contexts();
  private readonly selection = new Set<() => void>();
  private verdicts = new Map<string, Verdict>();
  /** 「元に戻す」の付いた、いま出ている通知 */
  private undoNotice: Notice | null = null;
  constructor(readonly shell: Shell) {}
  get app(): App {
    return this.shell.app;
  }
  get z(): Zones {
    return this.shell.z;
  }
  get settings(): Settings {
    return this.z.settings;
  }

  // ---- 選択 ----
  select(pane: Pane | null, rows: Row[]): void {
    this.selected = { pane, rows };
    for (const f of this.selection) f();
    if (rows.length && this.settings.autoPanel && !Platform.isMobile && pane?.id !== PANEL) void this.showPanel(false);
  }
  onSelect(fn: () => void): () => void {
    this.selection.add(fn);
    return () => this.selection.delete(fn);
  }
  /** 画面を描き直した後に、選択中の項目を新しい中身で置き換える */
  fresh(row: Row): Row | null {
    const i = row.item;
    if (!i) return row;
    const obj = i.obj ? (this.z.model.get(i.obj.id) ?? null) : null;
    const now = obj ? this.z.itemOf(obj) : this.z.itemAt(i.path);
    return now ? { ...row, item: { ...now, key: i.key, ...(i.ref ? { ref: i.ref } : {}) } } : null;
  }

  // ---- 知らせる ----
  attachAnnouncer(el: HTMLElement): void {
    this.announcer = el;
  }
  say(text: string): void {
    this.announcer?.setText(text);
  }
  toast(text: string, undo = false): void {
    if (!undo) {
      new Notice(text);
      return this.say(text);
    }
    const f = createFragment();
    f.createSpan({ text: `${text} ` });
    const b = f.createEl("button", { text: t("undo"), cls: "folder-zones-undo" });
    const n = new Notice(f, 8000);
    this.undoNotice = n;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      n.hide();
      void this.undo();
    });
    this.say(text);
  }
  /** 取り消しを積む。前の通知のボタンは別の操作を戻してしまうので、消す */
  pushUndo(label: string, count: number, run: () => Promise<boolean>): void {
    this.undoNotice?.hide();
    this.undoNotice = null;
    this.z.pushUndo(label, count, run);
  }
  why(r: Reason): string {
    return reason(r.code);
  }
  async undo(): Promise<void> {
    this.undoNotice?.hide();
    this.undoNotice = null;
    if (!this.z.undo.length) return this.toast(t("undo.none"));
    const top = this.z.undo[this.z.undo.length - 1];
    const ok = await this.guard(() => this.z.undoLast());
    this.toast(ok ? t("done.undo", { what: top?.label ?? "" }) : t("undo.failed"));
  }
  /** 失敗しても画面を壊さない */
  async guard<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (e) {
      console.error("Folder Zones", e);
      this.toast(reason("OTHER"));
      return null;
    }
  }
  /** 1件の操作の結果を知らせ、取り消しを積む */
  finish(r: Outcome | null, done: string, count = 1): boolean {
    if (!r) return false;
    if (!r.ok) {
      this.toast(this.why(r.reason));
      return false;
    }
    if (r.undo) this.pushUndo(done, count, r.undo);
    this.toast(done, !!r.undo);
    return true;
  }

  // ---- 移動（§13.7） ----
  /** つかんだ行から始める。運ぶものが無ければ false */
  startDrag(rows: Row[], loc: Loc | null, pane: Pane | null): Row[] {
    const items = carried(this.z, rows);
    const only = rows.length === 1 && rows[0]?.group ? groupLoc(rows[0].group) : loc;
    this.own = items.length ? { rows: items, loc: only, pane } : null;
    this.verdicts.clear();
    return items;
  }
  endDrag(): void {
    this.own = this.outer = null;
    this.zone = null;
    this.verdicts.clear();
    for (const d of this.docs()) d.body.removeClass("folder-zones-dragging");
  }
  /** 本体と、切り離したウィンドウの文書 */
  docs(): Set<Document> {
    const out = new Set([this.app.workspace.containerEl.doc]);
    this.app.workspace.iterateAllLeaves((l) => void out.add(l.view.containerEl.doc));
    return out;
  }
  get dragging(): boolean {
    return this.own !== null || this.zone !== null;
  }
  /** 今のドラッグ。Obsidian の側で始まったものは、公開の口が無いため、あれば読む */
  get drag(): Drag | null {
    if (this.own) return this.own;
    const s = (this.app as unknown as { dragManager?: { draggable?: { type?: string; file?: { path?: string }; files?: { path?: string }[] } | null } }).dragManager?.draggable;
    if (!s) return null;
    if (this.outer?.source !== s) {
      this.verdicts.clear();
      const paths = (s.type === "files" ? (s.files ?? []) : s.type === "file" || s.type === "folder" ? [s.file] : []).flatMap((f) => f?.path ?? []);
      const rows = paths.flatMap((p) => this.z.itemAt(p) ?? []).map(row);
      this.outer = { source: s, drag: rows.length ? { rows, loc: null, pane: null } : null };
    }
    return this.outer.drag;
  }
  zones(): Zone[] {
    return zoneOrder(this.settings.zoneOrder);
  }
  startZone(e: DragEvent, zone: Zone): void {
    if (!e.dataTransfer) return e.preventDefault();
    this.endDrag();
    this.zone = zone;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(MIME, JSON.stringify({ zone }));
  }
  /** つかんでいるゾーンと、その場所のゾーンを入れ替える */
  async swapZones(to: Zone): Promise<void> {
    const from = this.zone;
    this.endDrag();
    if (!from || from === to) return;
    const old = this.settings.zoneOrder;
    const put = async (o: Zone[]): Promise<boolean> => {
      this.settings.zoneOrder = o;
      return (await this.guard(async () => (await this.shell.saveSettings(), true))) ?? false;
    };
    if (!(await put(swapped(this.zones(), from, to)))) return;
    this.pushUndo(t("done.swap"), 1, () => put(old));
    this.say(t("done.swap"));
  }
  /** 手で並べ替える。順は設定に置き、ノートもファイルも変えない */
  async arrange(l: Loc, rows: Row[], moving: Set<string>, to: string, after: boolean, v = viewOf(this.z, l, l.kind === "zone" ? this.counts()[l.zone] : rows.length)): Promise<void> {
    const ids = reordered(rows, moving, to, after);
    const k = v.order;
    if (!ids || k === null) return;
    if (!(await this.putOrder(k, { ids }, t("done.order")))) return;
    // 並べるたびに知らせるとうるさいので、手動に切り替わったときだけにする
    if (v.manual) this.say(t("done.order"));
    else this.toast(t("done.manual"), true);
  }
  /** 手で並べた順をやめる。並べた順は残し、「手動」を選び直せば戻る */
  async resetOrder(k: string): Promise<void> {
    if (await this.putOrder(k, { ids: this.settings.orders[k]?.ids ?? [], off: true }, t("sort.reset"))) this.toast(t("done.reset"), true);
  }
  private async putOrder(k: string, to: Order, label: string): Promise<boolean> {
    const old = this.settings.orders[k];
    const put = async (o: Order | undefined): Promise<boolean> => {
      if (o) this.settings.orders[k] = o;
      else delete this.settings.orders[k];
      return (await this.guard(async () => (await this.shell.saveSettings(), true))) ?? false;
    };
    if (!(await put(to))) return false;
    this.pushUndo(label, 1, () => put(old));
    return true;
  }
  /** 落とせるか、落としたら何が起きるか。画面と実行で同じ計画を使う */
  judge(rows: Row[], from: Loc | null, target: Target, mode: Mode, toLoc: Loc | null = null): Verdict {
    // まとまりは中の項目に置き換える。ゴミ箱だけは、まとめて捨てる誤りを防ぐため、項目を選んでもらう
    if (rows.some((r) => r.zone || (r.group && target.to === "trash"))) return { plans: [], ok: false, text: reason("GROUP") };
    if (toLoc?.kind === "group" && target.to === "folder") return { plans: [], ok: false, text: reason("GROUP_VIEW") };
    const plans = carried(this.z, rows).flatMap((r) => (r.item ? [this.home(r.item, target) ? { item: r.item, target, ok: false, reason: { code: "ALREADY_THERE" } } as Plan : plan(this.z, r.item, this.aim(r.item, from, target, mode), mode)] : []));
    const good = plans.find((p) => p.ok);
    const bad = plans.find((p) => !p.ok);
    return { plans, ok: !!good, text: good ? this.describe(good) + (rows.length > 1 ? t("hint.count", { n: plans.filter((p) => p.ok).length }) : "") : bad ? this.why(bad.reason ?? { code: "OTHER" }) : "" };
  }
  /** 参照の表示を、参照している当のフォルダやノートへ落とした */
  private home(i: Item, g: Target): boolean {
    if (!i.ref) return false;
    return g.to === "note" ? g.id === i.ref.from : g.to === "folder" && this.z.folderObj(g.path)?.id === i.ref.from;
  }
  private aim(i: Item, from: Loc | null, t0: Target, mode: Mode): Target {
    // 参照表示を場所の外へ落としたら、参照を外すだけにする
    if (i.ref) return mode === "move" ? { to: "trash" } : t0;
    // 同じまとまりへのコピーは、付け替えるものが無いので写しを作る
    if (mode === "copy" && i.root && t0.to === "tag" && i.state === "RESOURCE" && (!t0.tag || this.z.tags(i).includes(t0.tag))) return { to: "zone", zone: "resources" };
    if (mode === "copy" && i.root && t0.to === "area" && i.state === "PROJECT") return { to: "zone", zone: "projects" };
    // タグのまとまりは Resources、領域のまとまりは Projects にしか無い。ほかのゾーンから来たものは、まずゾーンを移す
    if (t0.to === "tag" && i.root && i.state !== "RESOURCE") return { to: "zone", zone: "resources" };
    if (t0.to === "area" && i.root && i.state !== "PROJECT") return { to: "zone", zone: "projects" };
    if (t0.to === "tag" && from?.kind === "group" && from.by === "tag") return { ...t0, from: from.value || null };
    return t0;
  }
  /** ドラッグ中は同じ落とし先を何度も通るので、判定を覚えておく */
  judgeDrag(target: Target, mode: Mode, toLoc: Loc | null): Verdict {
    const key = `${mode}${toLoc?.kind ?? ""}${JSON.stringify(target)}`;
    const had = this.verdicts.get(key);
    if (had) return had;
    const v = this.drag ? this.judge(this.drag.rows, this.drag.loc, target, mode, toLoc) : { plans: [], ok: false, text: "" };
    this.verdicts.set(key, v);
    return v;
  }
  describe(p: Plan): string {
    const g = p.target;
    const to = g.to === "zone" ? ZONE_NAME[g.zone] : g.to === "folder" ? basename(g.path) : g.to === "note" ? (this.z.model.get(g.id)?.title ?? "") : g.to === "tag" ? (g.tag ?? "") : g.to === "area" ? (this.z.model.get(g.area)?.title ?? "") : "";
    if (p.verb === "govern" && g.to === "area" && !g.area) return t("hint.ungovern");
    if (p.verb === "tag" && g.to === "tag" && !g.from) return t("hint.tagAdd", { to });
    return t(`hint.${p.verb}`, { to });
  }
  /** 移す。確認が要るものだけ確認を出し、結果をまとめて知らせる */
  async perform(rows: Row[], from: Loc | null, target: Target, mode: Mode = "move", toLoc: Loc | null = null): Promise<boolean> {
    this.z.scan();
    const now = rows.flatMap((r) => this.fresh(r) ?? []);
    if (rows.length && !now.length) return this.toast(reason("MISSING_FILE")), false;
    const v = this.judge(now, from, target, mode, toLoc);
    const good = v.plans.filter((p) => p.ok);
    const bad = v.plans.filter((p) => !p.ok);
    if (!good.length) {
      const inUse = bad.length === 1 && ["RESOURCE_IN_USE", "AREA_IN_USE"].includes(bad[0]?.reason?.code ?? "") ? bad[0] : null;
      if (inUse?.item.obj && (target.to === "trash" || (target.to === "zone" && target.zone === "unsorted"))) return this.releaseThen(inUse, target.to === "trash");
      if (v.text) this.toast(v.text);
      return false;
    }
    const inputs = await this.confirm(good);
    if (!inputs) return false;
    const undos: (() => Promise<boolean>)[] = [];
    const failed: Reason[] = bad.flatMap((p) => p.reason ?? []);
    let n = 0;
    for (const [i, p] of good.entries()) {
      // 前の項目を動かした後では、計画のパスが古いことがある
      const now = this.fresh({ key: p.item.key, item: p.item })?.item;
      const q = now ? plan(this.z, now, p.target, mode) : p;
      const r = await this.guard(() => run(this.z, q, inputs[i] ?? {}));
      if (r?.ok) {
        n++;
        if (r.undo) undos.unshift(r.undo);
      } else if (r) failed.push(r.reason);
    }
    const first = good[0] as Plan;
    const g = first.target;
    const key: Key = `done.${first.verb}`;
    const text = t(key, { n, to: g.to === "zone" ? ZONE_NAME[g.zone] : g.to === "folder" ? basename(g.path) : "" });
    if (n) {
      if (undos.length) this.pushUndo(text, n, async () => {
        let ok = true;
        for (const u of undos) ok = (await u()) && ok;
        return ok;
      });
      const extra = failed.length ? ` ${t("done.refused", { n: failed.length, why: listed([...new Set(failed.map((f) => this.why(f)))]) })}` : "";
      this.toast(text + extra, undos.length > 0);
    } else if (failed[0]) this.toast(this.why(failed[0]));
    return n > 0;
  }
  private async releaseThen(p: Plan, trash: boolean): Promise<boolean> {
    const o = p.item.obj as Obj;
    const yes = await choose(this.app, { title: t("inUse.title"), lines: [this.why(p.reason ?? { code: "" }), t("inUse.list")], list: blockers(this.z, o).map((x) => x.title), choices: [{ label: t(trash ? "inUse.trash" : "inUse.unsort"), value: true, cta: true }] });
    if (!yes) return false;
    return this.finish(await this.guard(() => (trash ? discardAnyway(this.z, p.item) : unsortAnyway(this.z, o))), t(trash ? "done.trash" : "done.zone", { n: 1, to: "Unsorted" }));
  }
  /** 段階2の確認（§13.10）。段階1のものは何も出さない。取りやめたら null */
  private async confirm(plans: Plan[]): Promise<{ gate?: GateInput; outcome?: "DONE" | "DROPPED" }[] | null> {
    const z = this.z;
    const moving = plans.filter((p) => p.file && (p.verb === "zone" || p.loses));
    if (moving.length) {
      const lines = [t("moveFile.links")];
      if (moving.some((p) => p.loses === "attrs" || (p.loses && p.item.state === "PROJECT"))) lines.unshift(t("moveFile.attrs"));
      if (moving.some((p) => p.loses === "zone")) lines.unshift(t("moveFile.zone"));
      if (!(await choose(this.app, { title: t("moveFile.title"), lines, list: moving.map((p) => t("moveFile.path", { from: p.item.path, to: p.file ?? "" })), choices: [{ label: t("move"), value: true, cta: true }] }))) return null;
    }
    const files = plans.filter((p) => p.verb === "delete");
    if (files.length && !(await choose(this.app, { title: t("deleteFile"), lines: [t("deleteFile.text")], list: files.map((p) => p.item.path), choices: [{ label: t("delete"), value: true, danger: true }], final: true }))) return null;
    const archives = plans.filter((p) => p.verb === "trash" && p.item.root && p.item.obj?.state === "ARCHIVE");
    if (archives.length) {
      const list = archives.map((p) => {
        const o = p.item.obj as Obj;
        const s = z.model.snapshots(o.id)[0];
        return t("discardArchive.text", { name: o.title, members: z.model.members(o.id).length, pins: s ? z.model.pins(s.op).length : 0 });
      });
      if (!(await choose(this.app, { title: t("discardArchive"), list, choices: [{ label: t("toTrash"), value: true, cta: true }] }))) return null;
    }
    const unsorting = plans.filter((p) => p.verb === "zone" && p.target.to === "zone" && p.target.zone === "unsorted" && p.item.root && p.item.obj);
    const lost = unsorting.flatMap((p) => {
      const o = p.item.obj as Obj;
      return [...z.model.targets(o.id, "GOVERNED_BY"), ...z.model.targets(o.id, "DEPENDS_ON")];
    });
    if (lost.length && !(await choose(this.app, { title: t("unsort"), lines: [t("unsort.links", { names: listed(lost.map((x) => x.title)) })], choices: [{ label: t("unsort"), value: true, cta: true }] }))) return null;
    const out: { gate?: GateInput; outcome?: "DONE" | "DROPPED" }[] = [];
    for (const p of plans) {
      if (p.gate) {
        const o = p.item.obj;
        const a = await new GateModal(this.app, z, { naming: false, subject: p.item.name, ...gateFor(o, z.host.now()), ...(p.item.due === undefined ? {} : { lease: p.item.due }), renew: p.verb === "unfreeze", area: o ? (z.model.area(o.id)?.id ?? null) : null }).ask();
        if (!a) return null;
        out.push({ gate: a.gate });
      } else if (p.freeze) {
        const r = await this.confirmFreeze(p.item);
        if (!r) return null;
        out.push(r);
      } else out.push({});
    }
    return out;
  }
  private async confirmFreeze(i: Item): Promise<{ outcome?: "DONE" | "DROPPED" } | null> {
    const project = i.state === "PROJECT";
    const inside = i.obj ? freezeScope(this.z, i.obj) : null;
    const members = inside?.members.length ?? (i.folder ? this.z.filesUnder(i.path).filter((f) => extname(f.path) === "md").length : 0);
    const pins = inside?.pins.length ?? 0;
    if (!project && members + pins <= FREEZE_ASK && !inside?.severed && !inside?.tooLarge.length) return {};
    const lines = [
      ...(i.state === "INBOX" ? [t("freeze.asResource")] : []),
      t("freeze.scope", { name: i.name, members, pins }),
      ...(inside?.severed ? [t("freeze.severed", { n: inside.severed })] : []),
      ...(inside?.tooLarge.length ? [t("freeze.large", { names: listed(inside.tooLarge) })] : []),
      t("freeze.anytime"),
    ];
    const outcome = await choose<"DONE" | "DROPPED">(this.app, {
      title: t("freeze.title"), lines,
      choices: project ? [{ label: t("freeze.dropped"), value: "DROPPED" }, { label: t("freeze.done"), value: "DONE", cta: true }] : [{ label: t("freeze"), value: "DONE", cta: true }],
    });
    return outcome ? (project ? { outcome } : {}) : null;
  }
  /** 参照の表示は、キーやメニューでは動かさない。落としたときのように参照を外すと、思わぬ結果になる */
  private refsOnly(rows: Row[]): boolean {
    if (!rows.length || !rows.every((r) => r.item?.ref)) return false;
    this.toast(reason("REFERENCE"));
    return true;
  }
  async toZone(rows: Row[], zone: Zone, from: Loc | null = null): Promise<boolean> {
    if (this.refsOnly(rows)) return false;
    return this.perform(rows.filter((r) => !r.item?.ref), from, { to: "zone", zone });
  }
  trash(rows: Row[], from: Loc | null = null): Promise<boolean> {
    return this.perform(rows, from, { to: "trash" });
  }
  /** 受け付けられる移動先だけを並べる */
  destinations(rows: Row[], mode: Mode, zones: boolean): Option<Target>[] {
    const out: Option<Target>[] = [];
    const add = (label: string, detail: string, target: Target): void => {
      if (this.judge(rows, null, target, mode).ok) out.push({ label, detail, value: target });
    };
    if (zones) for (const zone of ZONES) add(ZONE_NAME[zone], t(`zone.${zone}`), { to: "zone", zone });
    for (const f of this.z.host.list()) {
      if (!f.folder || this.z.scope(f.path, true).at !== "top") continue;
      const i = this.z.itemAt(f.path);
      if (i && i.state !== "ARCHIVE" && i.obj?.discarded_at == null) add(f.path, ZONE_NAME[STATE_ZONE[i.state]], { to: "folder", path: f.path });
    }
    if (mode === "copy") for (const o of this.z.model.live()) if (o.kind === "NOTE" && (o.state === "PROJECT" || o.state === "AREA")) add(o.title, ZONE_NAME[STATE_ZONE[o.state]], { to: "note", id: o.id });
    return out;
  }
  async moveDialog(rows: Row[], from: Loc | null, foldersOnly = false): Promise<void> {
    if (this.refsOnly(rows)) return;
    rows = rows.filter((r) => !r.item?.ref);
    const target = await pick(this.app, this.destinations(rows, "move", !foldersOnly), t("pick.move"));
    if (target) await this.perform(rows, from, target);
  }
  async addReference(rows: Row[]): Promise<void> {
    const owners = this.z.model.live().filter((o) => o.state === "PROJECT" || o.state === "AREA");
    const options = owners.flatMap((o): Option<Target>[] => {
      const place = this.z.place(o);
      const target: Target | null = o.kind === "NOTE" ? { to: "note", id: o.id } : place ? { to: "folder", path: place } : null;
      const v = target && this.judge(rows, null, target, "copy");
      return target && v?.ok && v.plans[0]?.verb === "reference" ? [{ label: o.title, detail: ZONE_NAME[STATE_ZONE[o.effective]], value: target }] : [];
    });
    const target = await pick(this.app, options, t("pick.ref"));
    if (target) await this.perform(rows, null, target, "copy");
  }
  async duplicate(rows: Row[]): Promise<void> {
    for (const r of rows) {
      const i = r.item;
      if (!i) continue;
      // 同じ場所に写しを作る
      const target: Target = i.root ? { to: "zone", zone: STATE_ZONE[i.state] } : { to: "folder", path: dirname(i.path) };
      const v = this.judge([r], null, target, "copy");
      const p = v.plans[0];
      if (!p?.ok || p.verb !== "duplicate") {
        this.toast(v.text || reason("ALREADY_THERE"));
        continue;
      }
      await this.perform([r], null, target, "copy");
    }
  }
  copy(rows: Row[], loc: Loc | null, mode: Mode): void {
    // 参照のコピーは、元の項目のコピーとして扱う
    if (mode === "move" && this.refsOnly(rows)) return;
    const items = carried(this.z, rows).flatMap((r) => (!r.item?.ref ? [r] : mode === "copy" && r.item.obj ? [row(this.z.itemOf(r.item.obj))] : []));
    if (!items.length) return;
    const cut = this.clip?.mode === "move" || mode === "move";
    const only = rows.length === 1 && rows[0]?.group ? groupLoc(rows[0].group) : loc;
    this.clip = { mode, rows: items, loc: only };
    if (mode === "copy") void navigator.clipboard.writeText(this.linksFor(items) || items.map(nameOf).join("\n")).catch(() => undefined);
    if (cut) this.z.emit();
  }
  /** ほかの場所で文字などがコピーされたら、こちらの控えは古い */
  forgetClip(): void {
    const cut = this.clip?.mode === "move";
    this.clip = null;
    if (cut) this.z.emit();
  }
  /** 貼り付けたら何が起きるか。控えが無ければ null */
  pastable(target: Target | null, loc: Loc | null): Verdict | null {
    return this.clip && target ? this.judge(this.clip.rows.flatMap((r) => this.fresh(r) ?? []), this.clip.loc, target, this.clip.mode, loc) : null;
  }
  async paste(target: Target | null, loc: Loc | null): Promise<void> {
    const c = this.clip;
    if (!c || !target) return;
    // 続けて押しても二重に動かさない。取りやめたときは控えに戻す
    if (c.mode === "move") this.clip = null;
    const ok = await this.perform(c.rows, c.loc, target, c.mode, loc);
    if (c.mode !== "move") return;
    if (!ok) this.clip ??= c;
    this.z.emit();
  }
  linksFor(rows: Row[], source = ""): string {
    return rows.flatMap((r) => {
      const p = r.item && (r.item.obj ? this.z.path(r.item.obj.id) : r.item.folder ? null : r.item.path);
      if (!p || !r.item) return [];
      const text = this.z.host.linkText(p, source);
      return [text === r.item.name || !r.item.obj ? `[[${text}]]` : `[[${text}|${r.item.name}]]`];
    }).join("\n");
  }

  // ---- 名前・タグ・属性 ----
  async renameTo(i: Item, title: string): Promise<boolean> {
    if (title.trim() === i.name) return true;
    const r = await this.guard(() => rename(this.z, i, title));
    if (!this.finish(r, t("done.rename"))) return false;
    if (i.folder && i.obj) {
      const p = this.z.place(this.z.model.get(i.obj.id) ?? i.obj);
      if (p && basename(p) !== title.trim()) this.toast(t("rename.replaced", { name: basename(p) }));
    } else if (i.md && !this.z.env.bulk.get("renamedOnce")) {
      this.z.env.bulk.set("renamedOnce", true);
      this.toast(t("rename.once"));
    }
    return true;
  }
  async renameDialog(i: Item): Promise<void> {
    const v = await askText(this.app, t("rename"), i.name, t("save"));
    if (v !== null) await this.renameTo(i, v);
  }
  knownTags(): string[] {
    const out = new Set<string>();
    for (const f of this.z.host.list()) if (!f.folder && extname(f.path) === "md") for (const x of [...tagsOf(this.z.host.fm(f.path)?.tags), ...this.z.host.bodyTags(f.path)]) out.add(x);
    return [...out].sort((a, b) => a.localeCompare(b));
  }
  async addTag(rows: Row[]): Promise<void> {
    const notes = notesOf(this.z, rows.flatMap((r) => r.item ?? []));
    if (!notes.length) return this.toast(t("tag.none"));
    const tag = await pickTag(this.app, this.knownTags(), notes.length);
    const r = tag && (await this.guard(() => tagNotes(this.z, notes, tag)));
    if (!r) return;
    if (r.done) this.finish({ ok: true, undo: r.undo }, t("done.tagAdd", { n: r.done, tag }), r.done);
    else if (!r.failed) this.toast(t("tag.already", { tag }));
    if (r.failed) this.toast(t("tag.failed", { n: r.failed }));
  }
  async changeTags(rows: Row[], change: (l: string[]) => string[]): Promise<void> {
    const undos: (() => Promise<boolean>)[] = [];
    let last: Reason | null = null;
    for (const r of rows) {
      const res = r.item && (await this.guard(() => setTags(this.z, r.item as Item, change)));
      if (res && res.ok && res.undo) undos.push(res.undo);
      else if (res && !res.ok) last = res.reason;
    }
    if (!undos.length) return last ? this.toast(this.why(last)) : undefined;
    this.finish({ ok: true, undo: async () => (await Promise.all(undos.map((u) => u()))).every(Boolean) }, t("done.tag", { n: undos.length }), undos.length);
  }
  async renew(o: Obj): Promise<void> {
    const a = await new GateModal(this.app, this.z, { naming: false, subject: o.title, renew: true, previous: o.exit_criteria, lease: null, areas: false }).ask();
    if (a) this.finish(await this.guard(() => setAttrs(this.z, o, { exit_criteria: a.gate.exit_criteria, lease_until: a.gate.lease_until, renew: true })), t("renew"));
  }

  // ---- 作る ----
  /** 作ったものの場所を返す。やめたときと作れなかったときは null */
  async add(where: Loc, what: "default" | "folder" | "project" = "default"): Promise<string | null> {
    const z = this.z;
    const n: NewNote = { title: "" };
    if (where.kind === "zone") n.zone = where.zone;
    else if (where.kind === "group") {
      n.zone = where.zone;
      if (where.by === "tag" && where.value) n.tags = [where.value];
      if (where.by === "area" && where.value) n.attrs = { area: where.value };
    } else if (where.kind === "folder") n.folder = where.path;
    else n.zone = "unsorted";
    if (n.zone === "archives") return null;
    n.asFolder = what === "folder";
    if (what === "project") {
      const area = where.kind === "folder" ? z.folderObj(where.path)?.id : undefined;
      delete n.folder;
      n.zone = "projects";
      n.asFolder = true;
      n.attrs = { area };
    }
    if (n.zone === "projects") {
      const a = await new GateModal(this.app, z, { naming: true, area: n.attrs?.area ?? null }).ask();
      if (!a) return null;
      n.title = a.name;
      n.attrs = a.gate;
    } else {
      const v = await askText(this.app, t(what === "folder" ? "newFolder" : "title.enter"));
      if (v === null) return null;
      n.title = v.trim() || this.untitled();
    }
    // フォルダを作ったときは、並んでいる所に留まる
    const path = await this.make(n, what !== "folder");
    return path !== null && n.asFolder && this.z.host.entry(path)?.folder === false ? dirname(path) : path;
  }
  /** 右クリックしたフォルダの中に、空のフォルダを作る。作れたら true */
  async addSubfolder(i: Item): Promise<boolean> {
    const v = await askText(this.app, t("newSubfolder"));
    if (v === null) return false;
    return (await this.make({ title: v.trim() || this.untitled(), folder: i.path, asFolder: true })) !== null;
  }
  untitled(): string {
    const d = new Date(this.z.host.now());
    return `${t("untitled")} ${isoDay(d.getTime())} ${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
  }
  async make(n: NewNote, open = true): Promise<string | null> {
    const r = await this.guard(() => create(this.z, n));
    if (!r) return null;
    if (!r.ok) return this.toast(this.why(r.reason)), null;
    this.finish({ ok: true, undo: r.undo }, t("done.create", { name: n.title }));
    if (open && this.settings.openAfterCreate && this.z.host.entry(r.path)?.folder === false) await this.openPath(r.path);
    return r.path;
  }
  /** まだ管理していないノートを、その場で取り込む */
  async adopt(zone: Zone): Promise<void> {
    const options = this.z.host.list().flatMap((f): Option<Item>[] => {
      // ノート以外のファイルは、もともと Unsorted に並んでいる
      const i = !f.folder && (zone !== "unsorted" || extname(f.path) === "md") ? this.z.item(f) : null;
      return i?.root && !i.obj ? [{ label: i.name, detail: i.path, value: i }] : [];
    });
    const i = await pick(this.app, options, t("pick.note"));
    if (!i) return;
    if (zone !== "unsorted") return void (await this.toZone([{ key: i.key, item: i }], zone));
    const r = await this.guard(() => ensure(this.z, i));
    if (r && !r.ok) this.toast(this.why(r.reason));
  }

  // ---- ゴミ箱 ----
  async restore(rows: Row[]): Promise<void> {
    const undos: (() => Promise<boolean>)[] = [];
    for (const r of rows) {
      const o = r.item?.obj;
      const res = o && (await this.guard(() => restore(this.z, o)));
      if (res && res.ok && res.undo) undos.push(res.undo);
      else if (res && !res.ok) this.toast(this.why(res.reason));
    }
    if (undos.length) this.finish({ ok: true, undo: async () => (await Promise.all(undos.map((u) => u()))).every(Boolean) }, t("done.restore"), undos.length);
  }
  async purge(rows: Row[]): Promise<void> {
    const os = rows.flatMap((r) => r.item?.obj ?? []).filter((o) => o.discarded_at !== null && o.purged_at === null);
    if (!os.length) return;
    const z = this.z;
    const ids = os.flatMap((o) => [o.id, ...z.model.members(o.id, true).map((m) => m.id)]);
    const kept = ids.some((id) => z.model.snapshots(id).some((s) => !s.erased));
    const holders = kept ? pinnedBy(z, ids) : [];
    const a = await chooseWith(this.app, {
      title: t("purge.title"), final: true, list: os.map((o) => o.title), lines: [t("purge.text", { n: os.length }), t("purge.where")],
      ...(kept ? { toggle: t("purge.erase") } : {}), ...(os.length > 10 ? { typeNumber: os.length } : {}),
      notes: [...(holders.length ? [t("purge.pinned", { names: listed(holders.map((h) => h.title)) })] : []), t("purge.rest")],
      choices: [{ label: t("purge"), value: true, danger: true }],
    });
    if (!a) return;
    let failed: Reason | null = null;
    for (const o of os) {
      const r = await this.guard(() => purge(z, o, a.toggled));
      if (r && !r.ok) failed = r.reason;
    }
    this.toast(failed ? this.why(failed) : os.every((o) => !z.host.entry(z.place(o) ?? "")) ? t("done.purgeNow") : t("done.purge"));
  }
  emptyTrash(): Promise<void> {
    return this.purge(trashRoots(this.z).map((o) => ({ key: o.id, item: this.z.itemOf(o) })));
  }
  async fork(o: Obj): Promise<void> {
    const a = await new GateModal(this.app, this.z, { naming: false, subject: o.title, renew: true, previous: o.exit_criteria, lease: null }).ask();
    if (!a) return;
    const r = await this.guard(() => forkArchive(this.z, o, a.gate));
    if (!r) return;
    if (!r.ok) return this.toast(this.why(r.reason));
    this.toast(t("done.fork", { name: o.title }));
    await this.openPath(r.path);
  }

  // ---- 開く ----
  private leafFor(tab: boolean | "split"): WorkspaceLeaf {
    return tab === "split" ? this.app.workspace.getLeaf("split", "vertical") : this.app.workspace.getLeaf(tab ? "tab" : false);
  }
  async openPath(path: string, tab = false, project?: string): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return;
    this.shell.search.noteOpened(path);
    const o = this.z.objAt(path);
    // 画面そのものを置き換えないよう、管理画面からは新しいタブで開く
    const here = this.app.workspace.getMostRecentLeaf()?.view.getViewType();
    const leaf = this.leafFor(tab || here === HOME || here === WINDOW);
    if (o && o.effective === "ARCHIVE" && o.frozen_hash && o.file === null) return this.openArchive(o.id, o.frozen_hash, leaf);
    await leaf.openFile(f);
    if (project) this.contexts.set(leaf, path, project);
  }
  async openArchive(id: string, rev: string, leaf = this.leafFor(true)): Promise<void> {
    await leaf.setViewState({ type: ARCHIVE, active: true, state: { id, rev } });
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }
  /** 開く。フォルダは場所として、参照中の Resource は文脈を添えて */
  async openItem(i: Item, tab = false, from: Loc | null = null): Promise<void> {
    if (i.missing) return this.toast(t("badge.missing"));
    if (i.folder) return this.openLoc({ kind: "folder", path: i.path, ...(i.obj ? { id: i.obj.id } : {}) }, tab);
    let project: string | undefined;
    if (i.ref?.rel === "DEPENDS_ON") project = i.ref.from;
    else if (from?.kind === "folder" && !isInside(i.path, from.path)) project = this.z.folderObj(from.path)?.id;
    await this.openPath(i.path, tab, project);
  }
  /** 場所の中身は右サイドバーに出す。横幅の要る画面と、別のタブを頼まれたときは中央に開く */
  async openLoc(loc: Loc, tab: boolean | "split" = false): Promise<void> {
    const { workspace } = this.app;
    if (!tab && (loc.kind === "zone" || loc.kind === "folder" || loc.kind === "group" || loc.kind === "search")) return this.openSide(loc);
    const same = tab === true ? undefined : workspace.getLeavesOfType(WINDOW).find((l) => JSON.stringify((l.getViewState().state as { location?: Loc } | undefined)?.location) === JSON.stringify(loc));
    if (same && tab !== "split") return workspace.revealLeaf(same);
    const leaf = tab === "split" ? this.leafFor("split") : workspace.getLeaf("tab");
    await leaf.setViewState({ type: WINDOW, active: true, state: { location: loc } });
    await workspace.revealLeaf(leaf);
  }
  private sideLeaf(type: string): WorkspaceLeaf | undefined {
    const { workspace } = this.app;
    return workspace.getLeavesOfType(type).find((l) => l.getRoot() === workspace.rightSplit);
  }
  /** 右サイドバーの1枚を使い回す。詳細を隠さないよう、サイドパネルの上に並べる */
  private async openSide(loc: Loc): Promise<void> {
    const { workspace } = this.app;
    const had = this.sideLeaf(WINDOW);
    if (had) {
      await had.loadIfDeferred();
      await (had.view as Partial<{ go(l: Loc): Promise<void> }>).go?.(loc);
      return workspace.revealLeaf(had);
    }
    const panel = Platform.isMobile ? undefined : this.sideLeaf(PANEL);
    const leaf = panel ? workspace.createLeafBySplit(panel, "horizontal", true) : workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: WINDOW, active: true, state: { location: loc } });
    await workspace.revealLeaf(leaf);
  }
  /** 前に出ている空のタブ。新しいタブを増やさずに使う */
  private emptyLeaf(): WorkspaceLeaf | null {
    const l = this.app.workspace.getMostRecentLeaf();
    return l?.view.getViewType() === "empty" ? l : null;
  }
  async openHome(): Promise<void> {
    const { workspace } = this.app;
    const l = workspace.getLeavesOfType(HOME)[0] ?? this.emptyLeaf() ?? workspace.getLeaf("tab");
    if (l.view.getViewType() !== HOME) await l.setViewState({ type: HOME, active: true });
    await workspace.revealLeaf(l);
  }
  async openTree(): Promise<void> {
    await this.app.workspace.ensureSideLeaf(TREE, "left", { active: true, reveal: true });
  }
  /** 導入した直後に一度だけ、左サイドバーにツリーのタブを足す。前には出さず、閉じられたら二度と足さない */
  async offerTree(): Promise<void> {
    const { bulk } = this.z.env;
    if (bulk.get<boolean>("treeOffered")) return;
    bulk.set("treeOffered", true);
    // 起動時にツリーを出す設定なら、そちらが開く
    if (this.settings.treeFirst || this.app.workspace.getLeavesOfType(TREE).length) return;
    await this.app.workspace.ensureSideLeaf(TREE, "left", { active: false, reveal: false });
  }
  /** ツリーのタブを前に出す。フォーカスは移さず、閉じてあるサイドバーも開かない */
  async frontTree(): Promise<void> {
    const { workspace } = this.app;
    const leaf = await workspace.ensureSideLeaf(TREE, "left", { active: false, reveal: false });
    const side = [workspace.leftSplit, workspace.rightSplit].find((s) => s === leaf.getRoot());
    if (side && !side.collapsed) return workspace.revealLeaf(leaf);
    // 閉じたままタブだけを選ぶ公開の口が無い。無ければ何もしない
    (leaf.parent as unknown as { selectTab?: (l: WorkspaceLeaf) => void }).selectTab?.(leaf);
  }
  async showPanel(focus: boolean): Promise<void> {
    const { workspace } = this.app;
    const had = workspace.getLeavesOfType(PANEL)[0];
    if (had && !focus && !workspace.rightSplit.collapsed) return;
    const icons = Platform.isMobile ? undefined : this.sideLeaf(WINDOW);
    if (!had && icons) {
      const leaf = workspace.createLeafBySplit(icons, "horizontal");
      await leaf.setViewState({ type: PANEL, active: focus });
      return workspace.revealLeaf(leaf);
    }
    await workspace.ensureSideLeaf(PANEL, "right", { active: focus, reveal: true });
  }
  counts(): Record<Zone, number> {
    const r = rootsByZone(this.z);
    return Object.fromEntries(ZONES.map((x) => [x, r[x].length])) as Record<Zone, number>;
  }
  notice(n: Parameters<Zones["notify"]>[0]): void {
    if (n.kind === "rejected") return this.toast(t("rejected", { name: this.z.model.get(n.op.obj)?.title ?? "", reason: reason(n.reason) }));
    if (hasKey(n.key)) this.toast(t(n.key, { ...(n.args ?? {}), ...(typeof n.args?.reason === "string" ? { reason: reason(n.args.reason) } : {}) }));
  }
}
