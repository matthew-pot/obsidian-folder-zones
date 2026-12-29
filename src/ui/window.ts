import { ItemView, Menu, Platform, setIcon, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { STATE_ZONE, type Zone } from "../core/types";
import { ZONE_NAME, day, dotted, monthLabel, paired, reason, t } from "../i18n";
import type { PlaceView, SortKey } from "../service/settings";
import type { Target } from "../service/moves";
import { act, actionsFor as conflictActions } from "../service/reconcile";
import { forcePurge, pendingPurges } from "../service/archive";
import type { Item } from "../service/zones";
import { nameOf, refreshTitle, type Col } from "./cells";
import { WINDOW, type Ctl } from "./ctl";
import { refactorDialog } from "./dialogs";
import { trashButton } from "./home";
import { clipKeys, isMod, ListPane } from "./list";
import { actionsFor, fillMenu, pasteActions } from "./menu";
import { canAdd, canOpen, contents, folderPath, groupsFor, groupLoc, groupRows, inFolder, inOrder, locOf, MANY, movedLoc, parentOf, parseLoc, row, sameLoc, sortsFor, under, viewKey, viewOf, ZONE_ICON, type Loc, type Row, type Section } from "./places";

let serial = 0;
export class WindowView extends ItemView {
  navigation = true;
  private place: Loc = { kind: "zone", zone: "unsorted" };
  private list: ListPane | null = null;
  private filter = "";
  private readonly expanded = new Set<string>();
  private offs: (() => void)[] = [];
  private past: Loc[] = [];
  private next: Loc[] = [];
  private head!: HTMLElement;
  private body!: HTMLElement;
  private foot!: HTMLElement;
  private live!: HTMLElement;
  private rowsNow: Section[] = [];
  constructor(leaf: WorkspaceLeaf, private readonly ctl: Ctl, private readonly host: { ready: boolean; onUpdate(fn: () => void): () => void }) {
    super(leaf);
  }
  getViewType(): string {
    return WINDOW;
  }
  getDisplayText(): string {
    return this.titleOf(this.place);
  }
  getIcon(): string {
    const l = this.place;
    return l.kind === "zone" || l.kind === "group" ? ZONE_ICON[l.zone] : { folder: "folder", review: "list-checks", conflicts: "alert-triangle", trash: "trash-2", search: "search" }[l.kind];
  }
  getState(): Record<string, unknown> {
    return { location: this.place };
  }
  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const l = parseLoc((state as { location?: unknown } | null)?.location);
    if (l && !sameLoc(l, this.place)) {
      result.history = true;
      this.show(l);
    }
    await super.setState(state, result);
  }
  async onOpen(): Promise<void> {
    const el = this.contentEl;
    el.addClass("folder-zones-window");
    this.head = el.createDiv({ cls: "folder-zones-header" });
    this.body = el.createDiv({ cls: "folder-zones-body" });
    this.foot = el.createDiv({ cls: "folder-zones-foot" });
    this.live = el.createDiv({ cls: "folder-zones-live", attr: { "aria-live": "polite" } });
    this.list = new ListPane(this.ctl, this.body, {
      id: `${WINDOW}-${++serial}`,
      label: t("window"),
      loc: () => this.place,
      sections: () => this.rowsNow,
      icons: () => this.view().mode === "icon",
      columns: () => this.columns(),
      kids: (r) => this.kids(r),
      expandable: (r) => (this.place.kind === "trash" ? this.kids(r) !== null : canOpen(r)),
      open: (r, tab) => this.enter(r, tab),
      background: () => backgroundTarget(this.ctl, this.place),
      onColumn: (c) => this.sortBy(c === "name" ? "name" : c === "mtime" ? "mtime" : c === "extra" ? (this.zone() === "projects" ? "lease" : this.zone() === "archives" ? "archived" : "refs") : null),
      extra: (r, cell) => this.buttons(r, cell),
      order: (up) => this.order(up),
      empty: (cell) => this.empty(cell),
      expanded: this.expanded,
    });
    clipKeys(this, () => this.list?.el ?? null, (k) => this.list?.clipKey(k) ?? false);
    this.list.onPicking = () => this.renderFoot();
    this.offs.push(this.host.onUpdate(() => this.render()), this.ctl.onSelect(() => this.renderFoot()));
    el.addEventListener("keydown", (e) => {
      const up = Platform.isMacOS ? e.metaKey : e.altKey;
      if (up && e.key === "ArrowUp" && !(e.target as HTMLElement).matches("input")) {
        e.preventDefault();
        this.up();
      }
    });
    el.addEventListener("focusin", () => this.ctl.attachAnnouncer(this.live));
    this.render();
  }
  async onClose(): Promise<void> {
    this.offs.forEach((f) => f());
    this.list?.destroy();
  }

  // ---- 場所 ----
  private show(l: Loc): void {
    this.place = l;
    this.filter = "";
    if (this.list) {
      this.list.reset();
      this.render();
      this.ctl.select(this.list, []);
    }
    refreshTitle(this);
  }
  async go(l: Loc): Promise<void> {
    if (sameLoc(l, this.place)) return;
    this.past.push(this.place);
    this.next = [];
    await this.leaf.setViewState({ type: WINDOW, active: true, state: { location: l } });
  }
  private step(from: Loc[], to: Loc[]): void {
    const l = from.pop();
    if (!l) return;
    to.push(this.place);
    void this.leaf.setViewState({ type: WINDOW, active: true, state: { location: l } });
  }
  private up(): void {
    const p = parentOf(this.ctl.z, this.place);
    if (p) void this.go(p);
    else void this.ctl.openHome();
  }
  private enter(r: Row, tab: boolean): void {
    const loc: Loc | null = r.group ? { kind: "group", zone: r.group.zone, by: r.group.by, value: r.group.value } : r.item?.folder && !r.item.missing ? locOf(r.item) : null;
    // 中央のタブからでも、中身は右サイドバーに出す
    const here = Platform.isMobile || this.leaf.getRoot() === this.app.workspace.rightSplit;
    if (loc) return void (tab || !here ? this.ctl.openLoc(loc, tab) : this.go(loc));
    if (r.item) void this.ctl.openItem(r.item, tab, this.place);
  }
  private zone(): Zone | null {
    const l = this.place;
    if (l.kind === "zone" || l.kind === "group") return l.zone;
    return l.kind === "folder" ? STATE_ZONE[this.ctl.z.itemAt(folderPath(this.ctl.z, l) ?? l.path)?.state ?? "INBOX"] : null;
  }
  private view(): ReturnType<typeof viewOf> {
    const n = this.place.kind === "zone" ? this.ctl.counts()[this.place.zone] : 0;
    return viewOf(this.ctl.z, this.place, n);
  }
  private setView(v: PlaceView): void {
    const s = this.ctl.settings;
    const k = viewKey(this.ctl.z, this.place);
    s.views[k] = { ...s.views[k], ...v };
    void this.ctl.shell.saveSettings();
    this.render();
  }
  private sortBy(sort: SortKey | null): void {
    if (!sort) return;
    const v = this.view();
    this.setManual(false);
    this.setView(!v.manual && v.sort === sort ? { sort, desc: !v.desc } : { sort, desc: sort === "mtime" || sort === "ctime" || sort === "refs" || sort === "archived" || sort === "energy" });
  }
  private setManual(on: boolean): void {
    const k = this.view().order;
    const s = this.ctl.settings.orders;
    if (k !== null && (on || s[k])) s[k] = { ids: s[k]?.ids ?? [], ...(on ? {} : { off: true }) };
  }
  /** 並べ替えの元になる、絞り込む前の並び。up は展開した行 */
  private order(up: Row | null): { loc: Loc; rows: Row[] } | null {
    const { place } = this;
    if (place.kind === "trash") return null;
    if (up) return up.group ? { loc: groupLoc(up.group), rows: this.kids(up) ?? [] } : up.item ? { loc: locOf(up.item), rows: this.kids(up) ?? [] } : null;
    return place.kind === "zone" || place.kind === "group" || place.kind === "folder" ? { loc: place, rows: contents(this.ctl.z, place)?.[0]?.rows ?? [] } : null;
  }
  private columns(): Col[] {
    if (this.place.kind === "trash") return ["state", "discarded"];
    return ["state", "extra", "mtime", "tags"];
  }
  private kids(r: Row): Row[] | null {
    const { z } = this.ctl;
    if (r.group) return contents(z, { kind: "group", zone: r.group.zone, by: r.group.by, value: r.group.value })?.[0]?.rows.map((x) => ({ ...x, key: `${r.key}/${x.key}` })) ?? [];
    const i = r.item;
    if (this.place.kind === "trash") {
      const o = i?.obj;
      const l = o ? [...z.model.objs.values()].filter((x) => x.discarded_op === o.discarded_op && x.id !== o.id && x.purged_at === null) : [];
      return l.length ? l.map((x) => row(z.itemOf(x))) : null;
    }
    if (!i?.folder || i.missing || i.ref) return null;
    return under(r, inOrder(z, locOf(i), inFolder(z, i.path).map(row)));
  }
  /** 名前の変わったフォルダの中を開いていたら、付いていく */
  renamed(at: (p: string) => string): void {
    this.place = movedLoc(this.place, at);
    for (const l of [this.past, this.next]) l.forEach((x, i) => (l[i] = movedLoc(x, at)));
    const keys = [...this.expanded].map(at);
    this.expanded.clear();
    keys.forEach((k) => this.expanded.add(k));
  }
  private shown = "";
  titleOf(l: Loc): string {
    const { z } = this.ctl;
    switch (l.kind) {
      case "zone": return ZONE_NAME[l.zone];
      case "folder": return z.model.get(l.id)?.title ?? (l.path.split("/").pop() || l.path);
      case "group": return l.by === "tag" ? (l.value ? `#${l.value}` : t("untagged")) : l.by === "month" ? monthLabel(l.value) : (z.model.get(l.value)?.title ?? t("noArea"));
      case "search": return paired(t("search"), l.query);
      default: return t(l.kind);
    }
  }

  // ---- 描く ----
  /** 絞り込みが変わった。結果は先頭から見せる */
  private narrow(): void {
    if (this.list) this.list.el.scrollTop = 0;
    this.render();
  }
  render(): void {
    if (!this.host.ready || !this.list) return;
    const { z } = this.ctl;
    const searched = this.place.kind === "search" ? this.ctl.shell.search.search(this.place.query, null, 500).hits.map((h) => h.item) : [];
    const all = contents(z, this.place, searched);
    const f = this.filter.trim().toLowerCase();
    this.rowsNow = (all ?? []).map((s) => (f ? { ...s, rows: s.rows.filter((r) => nameOf(r).toLowerCase().includes(f)) } : s));
    // 日付の形式や領域の名前が変わったら、タブの名前も合わせる
    const title = this.getDisplayText();
    if (this.shown && title !== this.shown) refreshTitle(this);
    this.shown = title;
    this.renderHead(all === null, all?.reduce((n, s) => n + s.rows.length, 0) ?? 0);
    this.body.querySelector(".folder-zones-conflicts")?.remove();
    this.list.el.toggleClass("is-hidden", this.place.kind === "conflicts");
    if (this.place.kind === "conflicts") this.renderConflicts();
    else this.list.render();
    this.renderFoot();
  }
  private renderHead(gone: boolean, count: number): void {
    const { head, ctl, place } = this;
    const { z } = ctl;
    const typing = head.querySelector("input") === head.doc.activeElement && head.doc.activeElement ? (head.doc.activeElement as HTMLInputElement).selectionStart : null;
    head.empty();
    const icon = (parent: HTMLElement, name: string, label: string, run: (e: MouseEvent) => unknown, off = false): HTMLButtonElement => {
      const b = parent.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
      setIcon(b, name);
      b.disabled = off;
      b.addEventListener("click", (e) => void run(e));
      return b;
    };
    icon(head, "arrow-left", t("back"), () => this.step(this.past, this.next), !this.past.length).addClass("folder-zones-nav");
    if (!Platform.isMobile) icon(head, "arrow-right", t("forward"), () => this.step(this.next, this.past), !this.next.length).addClass("folder-zones-nav");
    const crumbs = head.createDiv({ cls: "folder-zones-crumbs", attr: { role: "navigation" } });
    const chain: Loc[] = [];
    for (let p = parentOf(z, place); p; p = parentOf(z, p)) chain.unshift(p);
    const zone = this.zone();
    setIcon(crumbs.createSpan({ cls: `folder-zones-icon${zone ? ` is-${zone}` : ""}` }), this.getIcon());
    crumbs.createEl("button", { text: t("home") }).addEventListener("click", () => void ctl.openHome());
    for (const l of chain) {
      crumbs.createSpan({ text: "›", cls: "folder-zones-sep" });
      crumbs.createEl("button", { text: this.titleOf(l) }).addEventListener("click", () => void this.go(l));
    }
    crumbs.createSpan({ text: "›", cls: "folder-zones-sep" });
    crumbs.createSpan({ text: this.titleOf(place), cls: "folder-zones-here", attr: { "aria-current": "page" } });
    const own = place.kind === "folder" ? z.folderObj(folderPath(z, place) ?? "") : null;
    const area = own ? z.model.area(own.id) : undefined;
    if (area) {
      const at = z.place(area);
      const chip = head.createEl("button", { cls: "folder-zones-chip", text: t("areaOf", { name: area.title }) });
      chip.addEventListener("click", () => (area.kind === "FOLDER" && at ? void this.go({ kind: "folder", path: at, id: area.id }) : at ? void ctl.openPath(at, true) : undefined));
    }
    if (gone) return;
    const tools = head.createDiv({ cls: "folder-zones-tools" });
    if (place.kind !== "conflicts") {
      const input = tools.createEl("input", { type: "search", placeholder: t("filter"), value: this.filter, cls: `folder-zones-filter${count > MANY ? " is-useful" : ""}`, attr: { "aria-label": t("filter") } });
      input.addEventListener("input", (e: Event & { isComposing?: boolean }) => {
        this.filter = input.value;
        if (!e.isComposing) this.narrow();
      });
      input.addEventListener("compositionend", () => this.narrow());
      input.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && this.filter) {
          this.filter = "";
          this.narrow();
        } else if (e.key === "ArrowDown") {
          const first = this.rowsNow.find((s) => s.rows.length)?.rows[0];
          if (first) this.list?.focusKey(first.key);
        }
      });
      if (typing !== null) {
        input.focus();
        input.setSelectionRange(typing, typing);
      }
    }
    const v = this.view();
    const groups = groupsFor(place);
    if (groups.length > 1) {
      const b = tools.createEl("button", { text: paired(t("view"), t(`view.${v.group}`)) });
      b.addEventListener("click", (e) => {
        const m = new Menu();
        for (const g of groups) m.addItem((x) => x.setTitle(t(`view.${g}`)).setChecked(v.group === g).onClick(() => this.setView({ group: g })));
        m.showAtMouseEvent(e);
      });
    }
    // まとまりの並びは、手で並べたことがあるときだけ選べればよい
    if (v.order !== null && (v.group === "folder" || ctl.settings.orders[v.order])) {
      const plain = v.group === "folder";
      const pick = (manual: boolean): void => {
        this.setManual(manual);
        this.setView({});
      };
      icon(tools, "arrow-up-down", paired(t("sort"), t(v.manual ? "sort.manual" : plain ? `sort.${v.sort}` : "sort.auto")), (e) => {
        const m = new Menu();
        const now = (s: SortKey): boolean => !v.manual && v.sort === s;
        if (plain) for (const s of sortsFor(z, place)) m.addItem((x) => x.setTitle(`${t(`sort.${s}`)}${now(s) ? (v.desc ? " ↓" : " ↑") : ""}`).setChecked(now(s)).onClick(() => this.sortBy(s)));
        else m.addItem((x) => x.setTitle(t("sort.auto")).setChecked(!v.manual).onClick(() => pick(false)));
        m.addItem((x) => x.setTitle(t("sort.manual")).setChecked(v.manual).onClick(() => pick(true)));
        m.showAtMouseEvent(e);
      });
    }
    if (place.kind !== "conflicts") icon(tools, v.mode === "icon" ? "list" : "layout-grid", t(v.mode === "icon" ? "mode.list" : "mode.icon"), () => this.setView({ mode: v.mode === "icon" ? "list" : "icon" }));
    const spot = canAdd(z, place);
    if (zone && spot) {
      icon(tools, "plus", t("add"), () => ctl.add(spot));
      icon(tools, "chevron-down", t("add.menu"), (e) => {
        const m = new Menu();
        if (place.kind === "folder") {
          m.addItem((x) => x.setTitle(t("newFolder")).setIcon("folder-plus").onClick(() => void ctl.add(spot, "folder")));
          if (own?.state === "AREA") m.addItem((x) => x.setTitle(t("newProjectHere")).setIcon("folder-kanban").onClick(() => void ctl.add(spot, "project")));
        } else {
          m.addItem((x) => x.setTitle(t("newTopFolder")).setIcon("folder-plus").onClick(() => void ctl.add(spot, "folder")));
          m.addItem((x) => x.setTitle(t("adopt")).setIcon("file-input").onClick(() => void ctl.adopt(zone)));
        }
        if (ctl.clip) fillMenu(m, pasteActions(ctl, { to: backgroundTarget(ctl, place), loc: place }));
        m.showAtMouseEvent(e);
      });
    }
    if (place.kind === "trash" && count) tools.createEl("button", { text: t("emptyTrash"), cls: "mod-warning" }).addEventListener("click", () => void ctl.emptyTrash());
    if (own || (place.kind === "folder" && !gone)) icon(tools, "more-horizontal", t("more"), (e) => {
      const it = z.itemAt(folderPath(z, place as Extract<Loc, { kind: "folder" }>) ?? "");
      if (it) fillMenu(new Menu(), actionsFor(ctl, [row(it)], null)).showAtMouseEvent(e);
    });
  }
  private renderFoot(): void {
    if (!this.host.ready || !this.list) return;
    const { foot, ctl } = this;
    foot.empty();
    const n = this.rowsNow.reduce((s, x) => s + x.rows.length, 0);
    const rows = this.list.selectedRows();
    if (Platform.isMobile && this.list.picking && rows.length) {
      for (const a of actionsFor(ctl, rows, this.place)) {
        if (a.off || !["move", "clip", "edit", "trash", "ref"].includes(a.group ?? "")) continue;
        const b = foot.createEl("button", { cls: "folder-zones-act", attr: { "aria-label": a.title } });
        setIcon(b.createSpan(), a.icon);
        b.createSpan({ text: a.title });
        b.addEventListener("click", () => {
          this.list?.clear();
          void a.run();
        });
      }
      const d = foot.createEl("button", { cls: "folder-zones-act", attr: { "aria-label": t("panel") } });
      setIcon(d.createSpan(), "info");
      d.createSpan({ text: t("panel") });
      d.addEventListener("click", () => void ctl.showPanel(true));
      return;
    }
    if (this.place.kind !== "conflicts") foot.createSpan({ text: dotted([t("status.items", { n }), ...(rows.length ? [t("status.selected", { n: rows.length })] : [])]) });
    const flow = this.place.kind === "review" ? ctl.z.model.flow(ctl.z.host.now()) : null;
    if (flow) foot.createSpan({ text: t("review.flow", { L: flow.L, lambda: flow.lambda.toFixed(1), W: flow.W === null ? "—" : Math.round(flow.W) }) });
    const waiting = this.place.kind === "trash" ? pendingPurges(ctl.z) : [];
    for (const p of waiting) {
      foot.createSpan({ text: t("purge.waiting", { names: p.title }) });
      // 長く届かない端末を待ち続けないための逃げ道。30日たつまでは出さない
      if (ctl.z.host.now() - p.at > 30 * 86_400_000) foot.createEl("button", { text: t("purgeNow"), cls: "mod-warning" }).addEventListener("click", () => void ctl.guard(() => forcePurge(ctl.z, p.op)));
    }
    if (!Platform.isMobile && this.place.kind !== "trash") trashButton(ctl, foot, null);
  }
  private empty(el: HTMLElement): void {
    const { place, ctl } = this;
    if (this.filter) return el.setText(t("empty.filter"));
    if (place.kind === "folder" && folderPath(ctl.z, place) === null) return el.setText(t("gone"));
    if (place.kind === "zone" && place.zone === "projects") {
      el.createDiv({ text: t("empty.projects") });
      return void el.createEl("button", { text: t("empty.projects.do"), cls: "mod-cta" }).addEventListener("click", () => void ctl.add(place));
    }
    el.setText(t(place.kind === "zone" && place.zone === "unsorted" ? "empty.unsorted" : place.kind === "trash" ? "empty.trash" : place.kind === "review" ? "empty.review" : place.kind === "search" ? "empty.search" : "empty.other"));
  }
  /** 整理とゴミ箱では、よく使う操作を行に置く */
  private buttons(r: Row, el: HTMLElement): void {
    const { ctl, place } = this;
    const i = r.item;
    const o = i?.obj;
    if (!i || !o || (place.kind !== "review" && place.kind !== "trash")) return;
    const bar = el.createSpan({ cls: "folder-zones-acts" });
    const add = (text: string, run: () => unknown, cls = ""): void => bar.createEl("button", { text, cls }).addEventListener("click", (e) => {
      e.stopPropagation();
      void run();
    });
    if (place.kind === "trash") {
      if (this.rowsNow[0]?.rows.some((x) => x.key === r.key)) {
        add(t("restore"), () => ctl.restore([r]));
        add(t("purge"), () => ctl.purge([r]), "mod-warning");
      }
    } else if (o.state === "PROJECT") {
      add(t("renew"), () => ctl.renew(o));
      add(t("refactor"), () => refactorDialog(ctl, o));
      add(t("freeze"), () => ctl.toZone([r], "archives"));
      add(t("unsort"), () => ctl.toZone([r], "unsorted"));
    } else add(t("move"), () => ctl.moveDialog([r], place));
  }
  private renderConflicts(): void {
    const { ctl } = this;
    const { z } = ctl;
    const el = this.body.createDiv({ cls: "folder-zones-conflicts" });
    const all = z.conflicts();
    if (!all.length) return void el.createDiv({ cls: "folder-zones-empty", text: t("empty.conflicts") });
    for (const c of all.slice(0, 300)) {
      const o = z.model.get(c.obj);
      const card = el.createDiv({ cls: "folder-zones-conflict" });
      card.createDiv({ text: t(`c.${c.kind}`), cls: "folder-zones-title" });
      const path = c.path ?? (o ? z.path(o.id) : null) ?? "";
      card.createDiv({ text: dotted([o?.title ?? "", path ?? "", day(c.at)].filter(Boolean)), cls: "folder-zones-note" });
      if (c.reason) card.createDiv({ text: reason(c.reason) });
      const bar = card.createDiv({ cls: "folder-zones-acts" });
      if (path && z.host.entry(path)?.folder === false) bar.createEl("button", { text: t("open") }).addEventListener("click", () => void ctl.openPath(path, true));
      for (const a of conflictActions(c)) bar.createEl("button", { text: t(`a.${a}`), cls: a === "delete" ? "mod-warning" : "" }).addEventListener("click", () => void ctl.guard(() => act(z, c, a)).then((r) => {
        if (r && !r.ok) ctl.toast(reason(r.reason.code));
        this.render();
      }));
    }
  }
}
/** 余白に落としたときの行き先 */
export function backgroundTarget(ctl: Ctl, l: Loc): Target | null {
  if (l.kind === "zone") return { to: "zone", zone: l.zone };
  if (l.kind === "folder") {
    const p = folderPath(ctl.z, l);
    return p === null ? null : { to: "folder", path: p };
  }
  if (l.kind === "group") return l.by === "tag" ? { to: "tag", tag: l.value || null, from: null } : l.by === "area" ? { to: "area", area: l.value || null } : { to: "zone", zone: l.zone };
  return l.kind === "trash" ? { to: "trash" } : null;
}
export { groupRows, isMod };
export type { Item };
