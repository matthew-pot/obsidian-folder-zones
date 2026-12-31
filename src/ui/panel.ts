import { Component, ItemView, MarkdownRenderer, Menu, Platform, prepareFuzzySearch, setIcon, TFile, type WorkspaceLeaf } from "obsidian";
import { isoDay } from "../core/dates";
import { energyAt } from "../core/energy";
import { splitNote, tagsOf } from "../core/note";
import { isNote } from "../core/files";
import { basename, dirname, extname } from "../core/paths";
import { STATE_ZONE, ZONES, type Obj, type ZoneState } from "../core/types";
import { fromUtf8, isBlank } from "../core/util";
import { ZONE_NAME, aside, day, dotted, reason, t } from "../i18n";
import { rehydrate } from "../service/archive";
import { staysInTrash, link, setArea, setAttrs } from "../service/moves";
import { staleOf } from "../service/review";
import { canDue } from "../service/subfolders";
import type { Item } from "../service/zones";
import type { Hit } from "../search/searcher";
import { snippet } from "../search/tokenize";
import { nameOf, putBadges, putIcon } from "./cells";
import { PANEL, type Ctl } from "./ctl";
import { refactorDialog } from "./dialogs";
import { isMod } from "./list";
import { actionsFor, fillMenu, type Action } from "./menu";
import { isImage, iconOf, inFolder, locOf, row, ZONE_ICON, type Row } from "./places";
import { changeDue, parseDue } from "./due";
import { RemindModal, nextText, ofFolder, ofProject, type Subject } from "./remind";

const SHOWN = 50;
const PREVIEW_LINES = 20;
/** 詳細・結果・入力欄の3段（§13.5） */
export class PanelView extends ItemView {
  private detail!: HTMLElement;
  private results!: HTMLElement;
  private list!: HTMLElement;
  private input!: HTMLInputElement;
  private hits: Hit[] = [];
  private actions: Action[] = [];
  /** 結果のうち選んでいる行。0 が入力欄に最も近い */
  private at = 0;
  private recalled = false;
  private timer = 0;
  private offs: (() => void)[] = [];
  private holding: Component | null = null;
  private turn = 0;
  private late = false;
  private peek: Row | null = null;
  private drawn = "";
  constructor(leaf: WorkspaceLeaf, private readonly ctl: Ctl, private readonly host: { ready: boolean; onUpdate(fn: () => void): () => void }) {
    super(leaf);
  }
  getViewType(): string {
    return PANEL;
  }
  getDisplayText(): string {
    return "Folder Zones";
  }
  getIcon(): string {
    return "panel-right";
  }
  async onOpen(): Promise<void> {
    const el = this.contentEl;
    el.addClass("folder-zones-panel-view");
    this.detail = el.createDiv({ cls: "folder-zones-detail" });
    this.results = el.createDiv({ cls: "folder-zones-results" });
    this.handle(this.results.createDiv({ cls: "folder-zones-handle", attr: { "aria-hidden": "true" } }));
    this.list = this.results.createDiv({ cls: "folder-zones-hits", attr: { role: "listbox" } });
    const foot = el.createDiv({ cls: "folder-zones-ask" });
    this.input = foot.createEl("input", { type: "text", placeholder: t("panel.placeholder"), attr: { "aria-label": t("panel.placeholder"), role: "combobox", "aria-expanded": "false", spellcheck: "false" } });
    this.input.addEventListener("input", (e: Event & { isComposing?: boolean }) => e.isComposing || this.typed());
    this.input.addEventListener("compositionend", () => this.typed());
    this.input.addEventListener("keydown", (e) => this.key(e));
    this.detail.addEventListener("focusout", () => {
      if (!this.late) return;
      this.late = false;
      this.detail.win.setTimeout(() => this.renderDetail());
    });
    this.offs.push(this.host.onUpdate(() => this.update()), this.ctl.onSelect(() => {
      this.peek = null;
      this.renderDetail();
    }));
    this.registerEvent(this.app.workspace.on("file-open", () => this.renderDetail()));
    this.update();
  }
  async onClose(): Promise<void> {
    this.offs.forEach((f) => f());
    this.holding?.unload();
    this.detail.win.clearTimeout(this.timer);
  }
  focusInput(text?: string): void {
    if (text !== undefined) this.input.value = text;
    this.input.focus();
    this.typed();
  }
  private update(): void {
    // 起動時に復元された画面は、保存した値が読める前に開く
    if (this.host.ready && !this.recalled) {
      this.recalled = true;
      const h = this.ctl.z.env.bulk.get<number>("panelSplit");
      if (h) this.split(h);
    }
    this.renderDetail();
    if (this.input.value) this.run();
  }
  private split(h: number): void {
    this.contentEl.setCssProps({ "--folder-zones-results": `${Math.round(Math.max(15, Math.min(80, h)))}%` });
  }
  private handle(el: HTMLElement): void {
    const set = (h: number): void => this.split(h);
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const box = this.contentEl.getBoundingClientRect();
      let h = 45;
      const move = (m: PointerEvent): void => set((h = ((box.bottom - m.clientY) / box.height) * 100));
      const up = (): void => {
        el.win.removeEventListener("pointermove", move);
        el.win.removeEventListener("pointerup", up);
        this.ctl.z.env.bulk.set("panelSplit", h);
      };
      el.win.addEventListener("pointermove", move);
      el.win.addEventListener("pointerup", up);
    });
  }

  // ---- 検索とコマンド ----
  private typed(): void {
    this.input.win.clearTimeout(this.timer);
    this.at = 0;
    const v = this.input.value;
    if (!v || v.startsWith(">")) return this.run();
    this.timer = this.input.win.setTimeout(() => this.run(), 150);
  }
  private run(): void {
    if (!this.host.ready) return;
    const v = this.input.value;
    const on = v.trim() !== "";
    this.results.toggleClass("is-open", on);
    this.input.setAttr("aria-expanded", String(on));
    this.hits = [];
    this.actions = [];
    this.list.empty();
    if (!on) {
      this.peek = null;
      return;
    }
    if (v.startsWith(">")) this.commands(v.slice(1).trim());
    else this.search(v.trim());
    this.point(Math.min(this.at, this.count() - 1), false);
  }
  private count(): number {
    return this.input.value.startsWith(">") ? this.actions.length : this.hits.length;
  }
  private commands(q: string): void {
    const { ctl } = this;
    const rows = ctl.selected.rows.length ? ctl.selected.rows : this.current().rows;
    const all: Action[] = [
      ...actionsFor(ctl, rows, ctl.selected.pane?.loc() ?? null).filter((a) => !a.off),
      { title: t("cmd.capture"), icon: "inbox", run: () => ctl.add({ kind: "zone", zone: "unsorted" }) },
      { title: t("cmd.newProject"), icon: "folder-kanban", run: () => ctl.add({ kind: "zone", zone: "projects" }) },
      { title: t("cmd.newArea"), icon: "folder-cog", run: () => ctl.add({ kind: "zone", zone: "areas" }) },
      { title: t("cmd.newResource"), icon: "library", run: () => ctl.add({ kind: "zone", zone: "resources" }) },
      { title: t("cmd.home"), icon: "layout-grid", run: () => ctl.openHome() },
      { title: t("undo"), icon: "undo-2", run: () => ctl.undo() },
    ];
    const f = q ? prepareFuzzySearch(q) : null;
    this.actions = f ? all.flatMap((a) => ({ a, m: f(a.title) })).filter((x) => x.m).sort((x, y) => (y.m?.score ?? 0) - (x.m?.score ?? 0)).map((x) => x.a) : all;
    [...this.actions].reverse().forEach((a, i) => {
      const n = this.actions.length - 1 - i;
      const el = this.line(n);
      setIcon(el.createSpan({ cls: "folder-zones-icon" }), a.icon);
      el.createSpan({ text: a.title, cls: "folder-zones-name" });
      el.addEventListener("click", () => this.choose(n, false));
    });
    if (!this.actions.length) this.list.createDiv({ text: t("empty.search"), cls: "folder-zones-note" });
  }
  private line(n: number): HTMLElement {
    return this.list.createDiv({ cls: "folder-zones-hit", attr: { "data-n": n, role: "option" } });
  }
  private search(q: string): void {
    const { ctl } = this;
    const context = this.app.workspace.getActiveFile()?.path ?? null;
    const { query, hits } = ctl.shell.search.search(q, context, SHOWN);
    this.hits = hits;
    const top = this.list.createDiv({ cls: "folder-zones-hits-head" });
    const p = ctl.shell.search.progress;
    if (p.done < p.total) top.createSpan({ text: t("panel.indexing", { done: p.done, total: p.total }), cls: "folder-zones-note" });
    if (!query.archive && query.asOf === null) top.createEl("button", { text: t("panel.archive") }).addEventListener("click", () => this.focusInput(`${q} in:archive`));
    if (hits.length) top.createEl("button", { text: t("openWindow") }).addEventListener("click", () => void ctl.openLoc({ kind: "search", query: q }));
    if (!hits.length) this.list.createDiv({ text: t("empty.search"), cls: "folder-zones-note" });
    // 順位の高いものほど入力欄の近く（下）に置く
    for (let n = hits.length - 1; n >= 0; n--) this.hit(hits[n] as Hit, n, query.text);
    const make = this.list.createDiv({ cls: "folder-zones-hit is-create" });
    setIcon(make.createSpan({ cls: "folder-zones-icon" }), "plus");
    make.createSpan({ text: t("panel.create", { name: q }), cls: "folder-zones-name" });
    make.addEventListener("click", () => void this.capture());
    this.list.scrollTop = this.list.scrollHeight;
  }
  private hit(h: Hit, n: number, q: string): void {
    const { ctl } = this;
    const el = this.line(n);
    putIcon(el, row(h.item));
    const text = el.createDiv({ cls: "folder-zones-hit-text" });
    mark(text.createDiv({ cls: "folder-zones-name" }), h.item.name, q);
    const zone = ZONE_NAME[STATE_ZONE[h.item.state]];
    const where = [zone, ...dirname(h.item.path).split("/").filter(Boolean)].join(" › ");
    text.createDiv({ text: h.hash ? dotted([where, day(h.item.obj?.archived_at ?? 0)]) : where, cls: "folder-zones-note" });
    const line = text.createDiv({ cls: "folder-zones-snippet" });
    void this.textOf(h).then((body) => {
      if (body === null || !line.isConnected) return;
      const s = snippet(body, q);
      line.appendText(s.before);
      line.createEl("mark", { text: s.hit });
      line.appendText(s.after);
    });
    el.addEventListener("click", (e) => (isMod(e) ? this.choose(n, true) : this.point(n)));
    el.addEventListener("dblclick", () => this.choose(n, false));
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.point(n);
      fillMenu(new Menu(), actionsFor(ctl, [row(h.item)], null)).showAtMouseEvent(e);
    });
  }
  private async textOf(h: Hit): Promise<string | null> {
    const { z } = this.ctl;
    try {
      if (h.hash) {
        const m = await z.manifest(h.hash);
        const b = m && (await z.cas.getContent(m.body));
        return b ? fromUtf8(b) : null;
      }
      const f = this.app.vault.getAbstractFileByPath(h.item.path);
      return f instanceof TFile && f.extension === "md" ? (await this.app.vault.cachedRead(f)).replace(/^---\n[\s\S]*?\n---\n?/, "") : null;
    } catch {
      return null;
    }
  }
  private point(n: number, show = true): void {
    this.at = Math.max(0, Math.min(this.count() - 1, n));
    for (const el of this.list.querySelectorAll<HTMLElement>("[data-n]")) {
      const on = el.dataset.n === String(this.at);
      el.toggleClass("is-selected", on);
      el.setAttr("aria-selected", String(on));
      if (on) el.scrollIntoView({ block: "nearest" });
    }
    const h = this.hits[this.at];
    if (show && h) {
      this.peek = row(h.item);
      this.renderDetail();
    }
  }
  private choose(n: number, tab: boolean): void {
    const a = this.actions[n];
    const h = this.hits[n];
    if (a) {
      this.input.value = "";
      this.run();
      return void a.run();
    }
    if (!h) return;
    this.ctl.shell.search.picked(h.key);
    if (h.hash && h.item.obj) void this.ctl.openArchive(h.item.obj.id, h.hash);
    else void this.ctl.openItem(h.item, tab);
  }
  private async capture(): Promise<void> {
    const title = this.input.value.trim();
    if (!title || title.startsWith(">")) return;
    this.input.value = "";
    this.run();
    await this.ctl.make({ title, zone: "unsorted" });
  }
  private key(e: KeyboardEvent): void {
    if (e.isComposing) return;
    const done = (fn: () => void): void => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    };
    if (e.key === "ArrowUp") return done(() => this.point(this.at + 1));
    if (e.key === "ArrowDown") return done(() => this.point(this.at - 1));
    if (e.key === "Enter" && isMod(e) && e.shiftKey) return done(() => void this.capture());
    if (e.key === "Enter") {
      // 入力の直後に Enter を押しても、古い結果を開かない
      return done(() => {
        this.input.win.clearTimeout(this.timer);
        const at = this.at;
        this.run();
        this.choose(at, isMod(e));
      });
    }
    if (e.key === "Escape" && this.input.value) return done(() => {
      this.input.value = "";
      this.run();
      this.renderDetail();
    });
  }

  // ---- 詳細 ----
  private current(): { rows: Row[]; from: string } {
    const { ctl } = this;
    if (this.peek) return { rows: [this.peek].flatMap((r) => ctl.fresh(r) ?? []), from: "hit" };
    if (ctl.selected.rows.length) return { rows: ctl.selected.rows.flatMap((r) => ctl.fresh(r) ?? []), from: "pane" };
    const f = this.app.workspace.getActiveFile();
    const i = f ? ctl.z.itemAt(f.path) : null;
    return { rows: i ? [row(i)] : [], from: "editor" };
  }
  renderDetail(): void {
    if (!this.host.ready) return;
    const { detail, ctl } = this;
    const a = detail.doc.activeElement;
    // 入力している最中に作り直すと、書きかけが消える
    if (a && detail.contains(a) && a.matches("input, textarea, select")) {
      this.late = true;
      return;
    }
    const { rows } = this.current();
    const key = rows.map((r) => r.key).join("\n");
    const keep = key === this.drawn ? detail.scrollTop : 0;
    this.drawn = key;
    this.turn++;
    this.holding?.unload();
    this.holding = new Component();
    this.holding.load();
    detail.empty();
    const first = rows[0];
    if (!first) {
      detail.createEl("p", { text: t("panel.help1"), cls: "folder-zones-note" });
      detail.createEl("p", { text: t("panel.help2"), cls: "folder-zones-note" });
    } else if (rows.length > 1) this.many(rows);
    else if (first.group) this.group(first);
    else if (first.item) {
      // 参照表示を選んだときは、元のものの詳細を出す
      const i = first.item.ref && first.item.obj ? ctl.z.itemOf(first.item.obj) : first.item;
      this.one({ key: i.key, item: i }, i);
    }
    detail.scrollTop = keep;
  }
  private head(r: Row, title: string): HTMLElement {
    const h = this.detail.createDiv({ cls: "folder-zones-detail-head" });
    putIcon(h, r);
    h.createDiv({ text: title, cls: "folder-zones-title" });
    return h;
  }
  private many(rows: Row[]): void {
    const { ctl, detail } = this;
    detail.createDiv({ text: t("panel.many", { n: rows.length }), cls: "folder-zones-title" });
    this.zones(rows, null);
    this.buttons([
      [t("move"), () => ctl.moveDialog(rows, null)],
      [t("tag.add"), () => ctl.addTag(rows)],
      [t("toTrash"), () => ctl.trash(rows, ctl.selected.pane?.loc() ?? null)],
    ]);
  }
  private group(r: Row): void {
    const g = r.group;
    if (!g) return;
    this.head(r, nameOf(r));
    this.detail.createDiv({ text: t("badge.items", { n: g.count }), cls: "folder-zones-note" });
    this.buttons([[t("open"), () => this.ctl.openLoc({ kind: "group", zone: g.zone, by: g.by, value: g.value })]]);
  }
  private buttons(list: [string, () => unknown, string?][]): void {
    const b = this.detail.createDiv({ cls: "folder-zones-acts" });
    for (const [text, run, cls] of list) b.createEl("button", { text, cls: cls ?? "" }).addEventListener("click", () => void run());
  }
  /** ゾーンへの移動ボタン。受け付けない所も薄く残し、押したら理由を出す */
  private zones(rows: Row[], one: Item | null): void {
    const { ctl, detail } = this;
    const bar = detail.createDiv({ cls: "folder-zones-moves", attr: { role: "group", "aria-label": t("move") } });
    const why = detail.createDiv({ cls: "folder-zones-error", attr: { role: "alert" } });
    const o = one?.obj;
    const before = o?.state === "ARCHIVE" && o.archived_from && o.archived_from !== "MEMBER" ? STATE_ZONE[o.archived_from as ZoneState] : null;
    for (const [n, zone] of ZONES.entries()) {
      const here = one ? STATE_ZONE[one.state] === zone : false;
      const v = here && one?.root ? null : ctl.judge(rows, null, { to: "zone", zone }, "move");
      const b = bar.createEl("button", { cls: `folder-zones-move${here ? " is-here" : ""}${v && !v.ok ? " is-off" : ""}`, attr: { "aria-pressed": String(here), "aria-disabled": String(!!v && !v.ok) } });
      setIcon(b.createSpan({ cls: `folder-zones-icon is-${zone}` }), ZONE_ICON[zone]);
      b.createSpan({ text: ZONE_NAME[zone] });
      b.createSpan({ text: here ? t("current") : before === zone ? t("before") : zone === "unsorted" ? "0" : String(n + 1), cls: "folder-zones-key" });
      b.addEventListener("click", () => {
        why.empty();
        if (!v) return;
        if (!v.ok) return why.setText(v.text);
        void ctl.toZone(rows, zone);
      });
    }
  }
  private field(label: string, value: string, o: { multi?: boolean; date?: boolean; locked?: string }, save: (v: string) => Promise<string | null>): void {
    const f = this.detail.createDiv({ cls: "folder-zones-field" });
    f.createDiv({ text: label, cls: "folder-zones-label" });
    const el = o.multi ? f.createEl("textarea", { attr: { rows: 2 } }) : f.createEl("input", { type: o.date ? "date" : "text" });
    el.value = value;
    el.ariaLabel = o.locked ?? label;
    if (o.locked) {
      el.readOnly = true;
      setIcon(f.createSpan({ cls: "folder-zones-lock", attr: { "aria-label": o.locked } }), "lock");
      return;
    }
    const err = f.createDiv({ cls: "folder-zones-error", attr: { role: "alert" } });
    let last = value;
    const commit = async (): Promise<void> => {
      if (el.value === last) return;
      const tried = el.value;
      const e = await save(tried);
      if (e === null) last = tried;
      err.setText(e ?? "");
    };
    el.addEventListener("blur", () => void commit());
    el.addEventListener("keydown", (e) => {
      const k = e as KeyboardEvent;
      if (k.isComposing) return;
      if (k.key === "Enter" && (!o.multi || isMod(k))) {
        k.preventDefault();
        void commit();
      } else if (k.key === "Escape") {
        el.value = last;
        el.blur();
      }
    });
  }
  private one(r: Row, i: Item): void {
    const { ctl, detail } = this;
    const { z } = ctl;
    const o = i.obj;
    const h = this.head(r, i.name);
    putBadges(h.createSpan({ cls: "folder-zones-sub" }), z, r);
    if (o && o.discarded_at !== null) {
      detail.createDiv({ text: t("panel.discarded", { at: day(o.discarded_at), zone: dotted([ZONE_NAME[STATE_ZONE[o.effective]], i.path]) }), cls: "folder-zones-note" });
      this.buttons([[t("restore"), () => ctl.restore([r])], [t("purge"), () => ctl.purge([r]), "mod-warning"]]);
      return this.preview(i);
    }
    const crumbs = detail.createDiv({ cls: "folder-zones-crumbs" });
    const zone = STATE_ZONE[i.state];
    crumbs.createEl("button", { text: ZONE_NAME[zone] }).addEventListener("click", () => void ctl.openLoc({ kind: "zone", zone }));
    let path = "";
    for (const part of dirname(i.path).split("/").filter(Boolean)) {
      path = path ? `${path}/${part}` : part;
      const at = z.itemAt(path);
      crumbs.createSpan({ text: "›", cls: "folder-zones-sep" });
      if (at?.folder) crumbs.createEl("button", { text: part }).addEventListener("click", () => void ctl.openLoc(locOf(at)));
      else crumbs.createSpan({ text: part });
    }
    const file = !i.md && !i.folder;
    const inFrozen = !i.root && i.state === "ARCHIVE";
    if (!i.root && i.top) detail.createDiv({ text: t("panel.belongs", { name: z.itemAt(i.top)?.name ?? basename(i.top) }), cls: "folder-zones-note" });
    if (!inFrozen && !i.missing) this.zones([r], i);
    this.buttons([
      [t(i.folder ? "openWindow" : file ? "openFile" : "open"), () => ctl.openItem(i, file)],
      ...(i.folder && o ? [[t("openNote"), () => ctl.openPath(z.path(o.id) ?? "", true)] as [string, () => unknown]] : []),
      ...(inFrozen || i.state === "ARCHIVE" ? [] : [[t("move"), () => ctl.moveDialog([r], null)] as [string, () => unknown]]),
      ...(inFrozen ? [] : [(staysInTrash(i) ? [t("toTrash"), () => ctl.trash([r])] : [t("delete"), () => ctl.trash([r]), "mod-warning"]) as [string, () => unknown, string?]]),
    ]);
    const locked = i.state === "ARCHIVE" ? t("panel.locked") : undefined;
    this.field(t("gate.name"), i.name, { locked }, async (v) => {
      if (isBlank(v)) return reason("BLANK_TITLE");
      return (await ctl.renameTo(i, v)) ? null : reason("OTHER");
    });
    if (o?.state === "PROJECT") this.project(r, o);
    if (canDue(z, i)) {
      this.field(t("gate.lease"), i.due === undefined ? "" : isoDay(i.due), { date: true }, async (v) => {
        const due = v === "" ? null : parseDue(v);
        if (v !== "" && (due === null || due < z.host.now())) return reason("BAD_LEASE");
        return (await changeDue(ctl, i, due)) ? null : reason("OTHER");
      });
      this.reminder(() => ofFolder(ctl, z.itemAt(i.path) ?? i));
    }
    this.tags(r, i, !!locked);
    if (o?.state === "AREA") this.links(t("panel.governs", { n: z.model.projectsOf(o.id).length }), z.model.projectsOf(o.id));
    if (o && o.effective === "RESOURCE" && z.model.users(o.id).length) this.usedBy(o);
    if (o?.state === "ARCHIVE" && i.root) this.archived(r, o);
    if (o && z.model.targets(o.id, "DEPENDS_ON").length) this.links(t("section.refs"), z.model.targets(o.id, "DEPENDS_ON"), o);
    if (i.folder) {
      const all = z.filesUnder(i.path);
      // フォルダノートはフォルダ自身なので、中身には数えない
      const own = o ? z.path(o.id) : null;
      const files = all.filter((f) => extname(f.path) !== "md").length;
      const notes = all.filter((f) => extname(f.path) === "md" && f.path !== own).length;
      detail.createDiv({ text: t("panel.contents", { notes, folders: i.missing ? 0 : inFolder(z, i.path).filter((x) => x.folder).length, files }), cls: "folder-zones-note" });
    }
    if (!o) detail.createDiv({ text: t("panel.unregistered"), cls: "folder-zones-note" });
    this.history(o);
    const p = o ? z.path(o.id) : i.path;
    if (p && !i.missing) this.counts(p);
    if (file) this.file(i);
    this.preview(i);
  }
  private reminder(of: () => Subject): void {
    const f = this.detail.createDiv({ cls: "folder-zones-field" });
    f.createDiv({ text: t("remind"), cls: "folder-zones-label" });
    f.createEl("button", { text: nextText(this.ctl, of()), cls: "folder-zones-mini folder-zones-remind-open" }).addEventListener("click", () => new RemindModal(this.ctl, of()).open());
  }
  private project(r: Row, o: Obj): void {
    const { ctl, detail } = this;
    const { z } = ctl;
    const set = async (args: Parameters<typeof setAttrs>[2]): Promise<string | null> => {
      const now = z.model.get(o.id);
      const x = now && (await ctl.guard(() => setAttrs(z, now, args)));
      if (!x) return reason("OTHER");
      if (!x.ok) return reason(x.reason.code);
      if (x.undo) ctl.pushUndo(o.title, 1, x.undo);
      return null;
    };
    this.field(t("gate.exit"), o.exit_criteria ?? "", { multi: true }, (v) => set({ exit_criteria: v.trim() }));
    this.field(t("gate.lease"), o.lease_until === null ? "" : isoDay(o.lease_until), { date: true }, async (v) => {
      const due = parseDue(v);
      return due === null ? reason("BAD_LEASE") : set({ lease_until: due });
    });
    this.reminder(() => ofProject(z.model.get(o.id) ?? o));
    this.field(t("gate.next"), o.next_step ?? "", {}, (v) => set({ next_step: v.trim() || null }));
    const areas = z.model.live().filter((x) => x.state === "AREA").sort((a, b) => a.title.localeCompare(b.title));
    if (areas.length) {
      const f = detail.createDiv({ cls: "folder-zones-field" });
      f.createDiv({ text: t("gate.area"), cls: "folder-zones-label" });
      const s = f.createEl("select", { cls: "dropdown", attr: { "aria-label": t("gate.area") } });
      s.createEl("option", { text: "—", value: "" });
      for (const a of areas) s.createEl("option", { text: a.title, value: a.id });
      s.value = z.model.area(o.id)?.id ?? "";
      s.addEventListener("change", () => void ctl.guard(() => setArea(z, z.model.get(o.id) ?? o, s.value || null)).then((x) => {
        s.blur();
        ctl.finish(x, t("done.govern"));
      }));
    }
    const e = energyAt(o.energy, o.energy_at, z.host.now());
    const row0 = detail.createDiv({ cls: "folder-zones-field is-row" });
    row0.createSpan({ text: t("panel.activity", { n: Math.round(e) }), cls: "folder-zones-label" });
    row0.createEl("meter", { attr: { min: 0, max: ctl.settings.threshold * 5, low: ctl.settings.threshold, value: Math.min(e, ctl.settings.threshold * 5), "aria-label": t("sort.energy") } });
    if (staleOf(z, o)) this.buttons([
      [t("renew"), () => ctl.renew(o), "mod-cta"],
      ...(o.file === null ? [[t("refactor"), () => refactorDialog(ctl, o)] as [string, () => unknown]] : []),
      [t("freeze"), () => ctl.toZone([r], "archives")],
    ]);
  }
  private tags(r: Row, i: Item, locked: boolean): void {
    const { ctl, detail } = this;
    const { z } = ctl;
    const path = i.obj ? z.path(i.obj.id) : i.md ? i.path : null;
    if (!path || !isNote(path)) return;
    const f = detail.createDiv({ cls: "folder-zones-field" });
    f.createDiv({ text: t("tags"), cls: "folder-zones-label" });
    const box = f.createDiv({ cls: "folder-zones-tags" });
    const own = tagsOf(z.host.fm(path)?.tags);
    for (const x of own) {
      const c = box.createSpan({ cls: "folder-zones-chip", text: `#${x}` });
      if (locked) continue;
      const b = c.createEl("button", { cls: "clickable-icon", attr: { "aria-label": `${t("delete")} #${x}` } });
      setIcon(b, "x");
      b.addEventListener("click", () => void ctl.changeTags([r], (l) => l.filter((y) => y !== x)));
    }
    for (const x of new Set(z.host.bodyTags(path))) if (!own.includes(x)) box.createSpan({ cls: "folder-zones-chip is-body", text: `#${x}${aside(t("tag.inBody"))}` });
    if (locked) return;
    const b = box.createEl("button", { cls: "clickable-icon", attr: { "aria-label": t(i.folder ? "tag.addIn" : "tag.add") } });
    setIcon(b, "plus");
    b.addEventListener("click", () => void ctl.addTag([r]));
  }
  private section(title: string): HTMLElement {
    const d = this.detail.createDiv({ cls: "folder-zones-block" });
    d.createDiv({ text: title, cls: "folder-zones-label" });
    return d;
  }
  private entry(parent: HTMLElement, o: Obj): HTMLElement {
    const { ctl } = this;
    const i = ctl.z.itemOf(o);
    const el = parent.createEl("button", { cls: "folder-zones-mini" });
    setIcon(el.createSpan({ cls: `folder-zones-icon is-${STATE_ZONE[o.effective]}` }), iconOf(i));
    el.createSpan({ text: o.title, cls: "folder-zones-name" });
    el.addEventListener("click", () => void ctl.openItem(i));
    return el;
  }
  private links(title: string, list: Obj[], from?: Obj): void {
    const { ctl } = this;
    const d = this.section(title);
    for (const x of list) {
      const el = this.entry(d, x);
      if (!from || from.effective === "ARCHIVE") continue;
      const b = el.createSpan({ cls: "clickable-icon", attr: { "aria-label": t("unlink"), role: "button" } });
      setIcon(b, "unlink");
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        void ctl.guard(() => link(ctl.z, from.id, x.id, "DEPENDS_ON", false)).then((r) => ctl.finish(r, t("done.unlink")));
      });
    }
  }
  /** 参照している側と、参照している段落の冒頭 */
  private usedBy(o: Obj): void {
    const { z } = this.ctl;
    const users = z.model.users(o.id);
    const d = this.section(t("panel.usedBy", { n: users.length }));
    const target = z.path(o.id);
    for (const u of users) {
      this.entry(d, u);
      const line = d.createDiv({ cls: "folder-zones-snippet" });
      const from = [u, ...z.model.members(u.id)].flatMap((x) => z.path(x.id) ?? []).find((p) => target && this.app.metadataCache.resolvedLinks[p]?.[target]);
      if (from && target) void this.lineOf(from, target).then((s) => line.setText(s));
    }
  }
  private async lineOf(from: string, target: string): Promise<string> {
    const f = this.app.vault.getAbstractFileByPath(from);
    if (!(f instanceof TFile)) return "";
    const c = this.app.metadataCache.getFileCache(f);
    const l = [...(c?.links ?? []), ...(c?.embeds ?? [])].find((x) => this.ctl.z.host.resolve(x.link, from) === target);
    if (!l) return "";
    return ((await this.app.vault.cachedRead(f)).split("\n")[l.position.start.line] ?? "").trim().slice(0, 120);
  }
  private archived(r: Row, o: Obj): void {
    const { ctl, detail } = this;
    const { z } = ctl;
    const s = z.model.snapshots(o.id)[0];
    if (s) detail.createDiv({ text: t("panel.frozenAt", { at: day(o.archived_at ?? s.at), from: ZONE_NAME[STATE_ZONE[(o.archived_from as ZoneState | null) ?? "INBOX"]], pins: z.model.pins(s.op).length }), cls: "folder-zones-note" });
    if (o.stub) detail.createDiv({ text: t("panel.stub"), cls: "folder-zones-note" });
    this.buttons([
      ...(o.frozen_hash ? [[t("archive.openView"), () => ctl.openArchive(o.id, o.frozen_hash ?? "")] as [string, () => unknown]] : []),
      [t("fork"), () => ctl.fork(o)],
      ...(o.stub ? [[t("rehydrate"), async () => ctl.finish(await ctl.guard(() => rehydrate(z, o)), t("rehydrate"))] as [string, () => unknown]] : []),
    ]);
  }
  private history(o: Obj | null): void {
    if (!o) return;
    const { ctl } = this;
    const all = ctl.z.model.snapshots(o.id);
    if (!all.length) return;
    const d = this.section(t("panel.history"));
    for (const s of all) {
      const from = s.from === "MEMBER" ? "" : ZONE_NAME[STATE_ZONE[s.from]];
      const b = d.createEl("button", { cls: "folder-zones-mini", text: from ? t("panel.history.row", { at: day(s.at), from }) : t("col.archived") + " " + day(s.at) });
      if (s.erased) {
        b.disabled = true;
        b.createSpan({ text: t("badge.erased"), cls: "folder-zones-sub" });
      }
      b.addEventListener("click", () => void ctl.openArchive(o.id, s.hash));
    }
  }
  private counts(path: string): void {
    const all = this.app.metadataCache.resolvedLinks;
    let n = 0;
    for (const p in all) if (all[p]?.[path]) n++;
    this.detail.createDiv({ text: t("panel.links", { in: n, out: Object.keys(all[path] ?? {}).length }), cls: "folder-zones-note" });
  }
  private preview(i: Item): void {
    const { ctl, detail, turn, holding } = this;
    const { z } = ctl;
    const o = i.obj;
    if (!i.md && !i.folder) return this.picture(i);
    const path = o ? z.path(o.id) : i.md ? i.path : null;
    if (!path && !o?.stub) return;
    const d = this.section(t("panel.preview"));
    const el = d.createDiv({ cls: "folder-zones-preview markdown-rendered" });
    void (async () => {
      let body: Uint8Array | null = null;
      try {
        if (o?.stub && o.frozen_hash) {
          const m = await z.manifest(o.frozen_hash);
          body = m && (await z.cas.getContent(m.body));
          if (!body) return el.setText(t("archive.missing"));
        } else if (path) body = splitNote(await z.host.read(path)).body;
      } catch {
        return;
      }
      if (turn !== this.turn || !body || !holding) return;
      // 埋め込みまで描くと重いので、リンクとして見せる
      const text = fromUtf8(body.slice(0, 20_000)).trim().split("\n").slice(0, PREVIEW_LINES).join("\n").replace(/!\[\[/g, "[[");
      if (!text) return d.remove();
      await MarkdownRenderer.render(this.app, text, el, path ?? "", holding);
      for (const x of el.querySelectorAll<HTMLInputElement>("input")) x.disabled = true;
      el.addEventListener("click", (e) => {
        const a = (e.target as HTMLElement).closest<HTMLElement>("a.internal-link");
        if (!a) return;
        e.preventDefault();
        void this.app.workspace.openLinkText(a.dataset.href ?? "", path ?? "", Platform.isMobile ? false : "tab");
      });
    })();
    detail.toggleClass("has-preview", true);
  }
  private picture(i: Item): void {
    const f = this.app.vault.getAbstractFileByPath(i.path);
    if (i.missing || !(f instanceof TFile) || !isImage(i.path)) return;
    this.section(t("panel.preview")).createEl("img", { cls: "folder-zones-picture", attr: { src: this.app.vault.getResourcePath(f), alt: i.name } });
  }
  /** ノート以外のファイルの、大きさと使われている場所 */
  private file(i: Item): void {
    const { ctl, detail } = this;
    if (i.missing) return;
    const size = i.size > 1048576 ? `${(i.size / 1048576).toFixed(1)} MB` : `${Math.ceil(i.size / 1024)} KB`;
    detail.createDiv({ text: dotted([i.path, t("panel.size", { size })]), cls: "folder-zones-note" });
    const all = this.app.metadataCache.resolvedLinks;
    const from = Object.keys(all).filter((p) => all[p]?.[i.path]);
    if (!from.length) return;
    const d = this.section(t("panel.embeds"));
    for (const p of from.slice(0, 50)) d.createEl("button", { cls: "folder-zones-mini", text: ctl.z.itemAt(p)?.name ?? basename(p) }).addEventListener("click", () => void ctl.openPath(p, true));
  }
}
function mark(el: HTMLElement, text: string, q: string): void {
  const w = q.trim().split(/\s+/).find((x) => x && text.toLowerCase().includes(x.toLowerCase()));
  if (!w) return el.setText(text);
  const at = text.toLowerCase().indexOf(w.toLowerCase());
  el.appendText(text.slice(0, at));
  el.createEl("mark", { text: text.slice(at, at + w.length) });
  el.appendText(text.slice(at + w.length));
}
