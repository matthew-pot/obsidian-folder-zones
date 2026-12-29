import { ItemView, Menu, Platform, setIcon, type WorkspaceLeaf } from "obsidian";
import { ZONES } from "../core/types";
import { ZONE_NAME, t } from "../i18n";
import { nameOf } from "./cells";
import { trashRoots } from "../service/moves";
import { zoneViewKey } from "../service/settings";
import { TREE, type Ctl } from "./ctl";
import { clipKeys, dropOn, ListPane } from "./list";
import { ancestors, canOpen, contents, governed, groupLoc, groupsFor, insideOf, locOf, references, rootsByZone, row, under, viewOf, type Loc, type Row, type Section } from "./places";

/** ゾーンごとの階層を、編集しながら見える所に出す。中身と規則はウィンドウと同じ */
export class TreeView extends ItemView {
  private list: ListPane | null = null;
  private filter = "";
  /** 絞り込む前に開いていた行。絞り込みをやめたら戻す */
  private before: string[] | null = null;
  private readonly expanded = new Set<string>();
  private readonly forced = new Set<string>();
  private offs: (() => void)[] = [];
  private foot!: HTMLElement;
  private recalled = false;
  private rows: Section[] = [];
  private following: string | null = null;
  constructor(leaf: WorkspaceLeaf, private readonly ctl: Ctl, private readonly host: { ready: boolean; onUpdate(fn: () => void): () => void }) {
    super(leaf);
  }
  getViewType(): string {
    return TREE;
  }
  getDisplayText(): string {
    return "Folder Zones";
  }
  getIcon(): string {
    return "list-tree";
  }
  async onOpen(): Promise<void> {
    const { ctl } = this;
    const el = this.contentEl;
    el.addClass("folder-zones-tree");
    const head = el.createDiv({ cls: "folder-zones-header" });
    const input = head.createEl("input", { type: "search", placeholder: t("filter"), cls: "folder-zones-filter", attr: { "aria-label": t("filter") } });
    const apply = (): void => {
      this.filter = input.value.trim().toLowerCase();
      if (this.filter) this.before ??= [...this.expanded];
      else if (this.before) {
        this.expanded.clear();
        this.before.forEach((k) => this.expanded.add(k));
        this.before = null;
      }
      if (this.list) this.list.el.scrollTop = 0;
      this.render();
    };
    input.addEventListener("input", (e: Event & { isComposing?: boolean }) => e.isComposing || apply());
    input.addEventListener("compositionend", apply);
    const b = head.createEl("button", { cls: "clickable-icon", attr: { "aria-label": t("view") } });
    setIcon(b, "sliders-horizontal");
    b.addEventListener("click", (e) => this.viewMenu(e));
    const body = el.createDiv({ cls: "folder-zones-body" });
    this.list = new ListPane(ctl, body, {
      id: TREE, label: t("tree"), tree: true,
      loc: () => null,
      sections: () => this.rows,
      icons: () => false,
      columns: () => [],
      kids: (r) => this.kids(r),
      expandable: canOpen,
      open: (r, tab) => this.enter(r, tab),
      background: () => null,
      order: (up) => this.order(up),
      empty: (x) => x.setText(t("empty.filter")),
      expanded: this.expanded,
      onExpand: () => this.save(),
    });
    clipKeys(this, () => this.list?.el ?? null, (k) => this.list?.clipKey(k) ?? false);
    this.foot = el.createDiv({ cls: "folder-zones-foot" });
    this.offs.push(this.host.onUpdate(() => this.render()));
    this.registerEvent(this.app.workspace.on("file-open", (f) => f && this.follow(f.path)));
    this.render();
    const open = this.app.workspace.getActiveFile();
    if (open) this.follow(open.path);
  }
  async onClose(): Promise<void> {
    this.offs.forEach((f) => f());
    this.list?.destroy();
  }
  private expandedFrom(): void {
    for (const k of this.ctl.z.env.bulk.get<string[]>("treeOpen") ?? []) this.expanded.add(k);
  }
  private save(): void {
    if (!this.before) this.ctl.z.env.bulk.set("treeOpen", [...this.expanded].slice(-500));
  }
  renamed(at: (p: string) => string): void {
    const keys = [...this.expanded].map(at);
    this.expanded.clear();
    keys.forEach((k) => this.expanded.add(k));
    if (this.before) this.before = this.before.map(at);
    this.save();
  }
  private viewMenu(e: MouseEvent): void {
    const m = new Menu();
    for (const zone of ZONES) {
      const loc = { kind: "zone" as const, zone };
      const groups = groupsFor(loc);
      const now = viewOf(this.ctl.z, loc, this.ctl.counts()[zone]).group;
      if (groups.length > 1) for (const g of groups) m.addItem((x) => x.setSection(zone).setTitle(`${ZONE_NAME[zone]}: ${t(`view.${g}`)}`).setChecked(g === now).onClick(() => {
        const k = zoneViewKey(zone);
        this.ctl.settings.views[k] = { ...this.ctl.settings.views[k], group: g };
        void this.ctl.shell.saveSettings();
        this.ctl.z.emit();
      }));
    }
    m.showAtMouseEvent(e);
  }

  // ---- 中身 ----
  render(): void {
    if (!this.host.ready || !this.list) return;
    // 起動時に復元された画面は、保存した値が読める前に開く
    if (!this.recalled) {
      this.recalled = true;
      this.expandedFrom();
    }
    const counts = rootsByZone(this.ctl.z);
    this.forced.clear();
    this.rows = [{ rows: this.ctl.zones().map((zone): Row => ({ key: `zone:${zone}`, zone, count: counts[zone].length })) }];
    if (this.filter) {
      for (const zone of this.ctl.zones()) this.match({ key: `zone:${zone}`, zone });
      this.rows = [{ rows: this.rows[0]?.rows.filter((r) => this.forced.has(r.key)) ?? [] }];
    }
    this.list.render();
    this.renderFoot();
  }
  /** 名前が一致した項目の祖先を残す。1段ずつ下りて、一致があれば開いておく */
  private match(r: Row): boolean {
    const own = !r.zone && nameOf(r).toLowerCase().includes(this.filter);
    let below = false;
    for (const k of this.rawKids(r) ?? []) below = this.match(k) || below;
    if (own || below) this.forced.add(r.key);
    if (below) this.expanded.add(r.key);
    return own || below;
  }
  private kids(r: Row): Row[] | null {
    const l = this.rawKids(r);
    return l && this.filter ? l.filter((x) => this.forced.has(x.key)) : l;
  }
  private rawKids(r: Row): Row[] | null {
    const { z } = this.ctl;
    if (r.zone) return contents(z, { kind: "zone", zone: r.zone })?.[0]?.rows ?? [];
    if (r.group) return contents(z, { kind: "group", zone: r.group.zone, by: r.group.by, value: r.group.value })?.[0]?.rows.map((x) => ({ ...x, key: `${r.key}/${x.key}` })) ?? [];
    const i = r.item;
    if (!i?.folder || i.missing || i.ref) return null;
    const own = insideOf(z, i);
    if (!this.ctl.settings.treeRefs || !i.root || !i.obj) return under(r, own);
    return under(r, [...own, ...references(z, i.obj).map(row), ...governed(z, i.obj).map(row)]);
  }
  /** 手で並べ替える一覧。順の置き場所はウィンドウと同じなので、並びもそろう。ゾーンの行は別に入れ替える */
  private order(up: Row | null): { loc: Loc; rows: Row[] } | null {
    if (up?.zone) return { loc: { kind: "zone", zone: up.zone }, rows: this.rawKids(up) ?? [] };
    if (up?.group) return { loc: groupLoc(up.group), rows: this.rawKids(up) ?? [] };
    return up?.item ? { loc: locOf(up.item), rows: insideOf(this.ctl.z, up.item) } : null;
  }
  private enter(r: Row, tab: boolean): void {
    const { ctl } = this;
    if (r.zone) return void ctl.openLoc({ kind: "zone", zone: r.zone }, tab);
    if (r.group) return void ctl.openLoc({ kind: "group", zone: r.group.zone, by: r.group.by, value: r.group.value }, tab);
    if (r.item?.folder) return void ctl.openLoc(locOf(r.item), tab);
    if (r.item) void ctl.openItem(r.item, tab);
  }
  private renderFoot(): void {
    const { ctl, foot } = this;
    foot.empty();
    const line = (icon: string, text: string, n: number, kind: "conflicts" | "trash"): HTMLElement => {
      const b = foot.createEl("button", { cls: "folder-zones-mini" });
      setIcon(b.createSpan({ cls: "folder-zones-icon" }), icon);
      b.createSpan({ text, cls: "folder-zones-name" });
      b.createSpan({ text: String(n), cls: "folder-zones-sub" });
      b.addEventListener("click", () => void ctl.openLoc({ kind }));
      return b;
    };
    const n = ctl.z.conflicts().length;
    if (n) line("alert-triangle", t("conflicts"), n, "conflicts");
    const trash = line("trash-2", t("trash"), trashRoots(ctl.z).length, "trash");
    if (!Platform.isMobile) dropOn(ctl, trash, { to: "trash" }, null);
  }

  /** 開いているノートの所まで開き、フォーカスを奪わずに見せる */
  follow(path: string): void {
    if (!this.ctl.settings.treeFollow || !this.host.ready || !this.list || this.filter) return;
    const a = ancestors(this.ctl.z, path);
    if (!a) return;
    this.following = path;
    const zoneKey = `zone:${a.zone}`;
    this.expanded.add(zoneKey);
    // グループの表示では、項目の鍵にグループが付く
    const v = viewOf(this.ctl.z, { kind: "zone", zone: a.zone }, this.ctl.counts()[a.zone]);
    let prefix = "";
    if (v.group !== "folder") {
      const root = a.folders[0] ?? path;
      const g = this.kids({ key: zoneKey, zone: a.zone })?.find((r) => this.rawKids(r)?.some((x) => x.item?.path === root));
      if (!g) return;
      this.expanded.add(g.key);
      prefix = `${g.key}/`;
    }
    for (const f of a.folders) {
      this.expanded.add(prefix + f);
      if (prefix) prefix += `${f}/`;
    }
    this.list.render();
    this.list.reveal(prefix + path);
  }
  get followed(): string | null {
    return this.following;
  }
}
