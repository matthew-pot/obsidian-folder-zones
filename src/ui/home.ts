import { ItemView, Platform, setIcon, type WorkspaceLeaf } from "obsidian";
import { STATE_ZONE, ZONES, type Zone } from "../core/types";
import { ZONE_NAME, paired, t } from "../i18n";
import { trashRoots } from "../service/moves";
import { orphans, staleProjects, unsetProjects } from "../service/review";
import { badgeText, labelOf, nameOf, putBadges, putDue, putIcon } from "./cells";
import { HOME, type Ctl, type Pane } from "./ctl";
import { clipKeys, dragMode, dropOn, isMod } from "./list";
import { actionsFor, fillMenu, newFolderActions, pasteActions, type Spot } from "./menu";
import { listenSweep, onHandle } from "./sweep";
import { MIME } from "./ctl";
import { Menu } from "obsidian";
import { resume } from "../service/export";
import { branches, contents, groupLoc, homeRows, insideOf, locOf, orderId, rootsByZone, ZONE_ICON, type Branch, type Loc, type Row, type View } from "./places";

/** 一度に作る項目の数。続きは、下端に近づいたら足す */
const CHUNK = 60;
interface Shelf { el: HTMLElement; rows: Branch[]; shown: number; view: View; top: Row[] }
/** 並べ替えの差し込み先。mark は線を出す行 */
interface Slot { to: Row; after: boolean; mark: HTMLElement; across: boolean }
const OPEN = "homeOpen";
export class HomeView extends ItemView implements Pane {
  readonly id = HOME;
  navigation = true;
  private rows = new Map<string, Row>();
  private picked = new Set<string>();
  private focused: string | null = null;
  /** 最後に触れたゾーン。貼り付け先になる */
  private zone: Zone | null = null;
  private groups = new Map<string, Row>();
  /** ゾーンごとの、縦にスクロールする棚 */
  private shelves = new Map<Zone, Shelf>();
  /** ポインタが新しく乗ったゾーン。方向キーで動き始めたら忘れる */
  private over: Zone | null = null;
  private lastOver: Zone | null = null;
  private folded = true;
  /** 利用者が開閉した枝。触れていないものは既定に従う */
  private readonly told = new Map<string, boolean>();
  private recalled = false;
  private readonly twigs = new Map<string, Branch>();
  /** つかんでいるものが同じ親の下にあれば、その並びの中で並べ替えられる */
  private held: { zone: Zone; up: Branch | null; ids: Set<string>; among: Set<string> } | null = null;
  private offs: (() => void)[] = [];
  constructor(leaf: WorkspaceLeaf, private readonly ctl: Ctl, private readonly host: { ready: boolean; onUpdate(fn: () => void): () => void }) {
    super(leaf);
  }
  getViewType(): string {
    return HOME;
  }
  getDisplayText(): string {
    return "Folder Zones";
  }
  getIcon(): string {
    return "layout-grid";
  }
  loc(): Loc | null {
    return null;
  }
  focusKey(key: string): void {
    this.focused = key;
    [...this.contentEl.querySelectorAll<HTMLElement>("[data-key], [data-group]")].find((e) => (e.dataset.key ?? e.dataset.group) === key)?.focus({ preventScroll: true });
  }
  async onOpen(): Promise<void> {
    this.contentEl.addClass("folder-zones-home");
    this.offs.push(this.host.onUpdate(() => this.render()), this.ctl.onSelect(() => this.mark()));
    this.contentEl.addEventListener("keydown", (e) => this.key(e));
    const touch = (e: Event): void => {
      const z = (e.target as HTMLElement).closest<HTMLElement>("[data-zone]")?.dataset.zone;
      if (z) this.zone = z as Zone;
    };
    this.contentEl.addEventListener("pointerdown", touch);
    this.contentEl.addEventListener("focusin", touch);
    if (!Platform.isMobile) this.listenSweep();
    this.contentEl.addEventListener("pointerover", (e) => {
      this.hurry(e.target as HTMLElement);
      const z = ((e.target as HTMLElement).closest<HTMLElement>("[data-zone]")?.dataset.zone ?? null) as Zone | null;
      if (z !== this.lastOver) this.over = this.lastOver = z;
    });
    this.contentEl.addEventListener("pointerleave", () => (this.over = this.lastOver = null));
    clipKeys(this, () => this.contentEl, (k) => this.clipKey(k, null));
    // 画面のどこにもフォーカスが無いときも、方向キーで見て回れるようにする
    for (const k of ["ArrowUp", "ArrowDown"]) this.scope?.register([], k, (e) => (this.contentEl.contains(e.target as Node) || (e.target as HTMLElement).matches("input, textarea, select, [contenteditable=true]") ? undefined : this.step(null, k === "ArrowDown" ? 1 : -1) ? false : undefined));
    this.render();
  }
  async onClose(): Promise<void> {
    this.offs.forEach((f) => f());
    if (this.ctl.selected.pane === this) this.ctl.select(null, []);
  }

  render(): void {
    const { contentEl: el, ctl } = this;
    const z = ctl.z;
    const held = el.contains(el.doc.activeElement);
    const active = held ? this.focused : null;
    const old = new Map([...this.shelves].map(([zone, s]) => [zone, { shown: s.shown, top: s.el.scrollTop }]));
    this.shelves.clear();
    const top = el.scrollTop;
    el.empty();
    this.rows.clear();
    this.groups.clear();
    this.twigs.clear();
    if (!this.host.ready) return;
    // 起動時に復元された画面は、保存した値が読める前に開く
    if (!this.recalled) {
      this.recalled = true;
      for (const [k, on] of z.env.bulk.get<[string, boolean][]>(OPEN) ?? []) this.told.set(k, on);
    }
    const roots = rootsByZone(z);
    this.header(el);
    this.warnings(el);
    const hint = el.createDiv({ cls: "folder-zones-hint", attr: { "aria-hidden": "true" } });
    const grid = el.createDiv({ cls: "folder-zones-panels" });
    // 最後の位置は、下端の横長の帯になる
    const order = ctl.zones();
    for (const [i, zone] of order.entries()) {
      const strip = i === order.length - 1;
      const p = this.panel(strip ? el : grid, zone, roots[zone].length, hint);
      if (strip) p.addClass("is-strip");
      if (strip) p.toggleClass("is-folded", this.folded);
      const list = p.createDiv({ cls: strip ? "folder-zones-strip" : "folder-zones-summary" });
      this.shelf(zone, list, homeRows(z, zone, roots[zone]), old.get(zone));
      if (zone === "unsorted" && !roots.unsorted.length) list.createSpan({ text: t("empty.unsorted"), cls: "folder-zones-note" });
    }
    if (!Platform.isMobile) trashButton(ctl, el, hint);
    this.mark();
    // 高さは全部を並べ終えてから決まる
    for (const [zone, s] of this.shelves) s.el.scrollTop = old.get(zone)?.top ?? 0;
    el.scrollTop = top;
    if (active) this.focusKey(active);
    // 貼り付けた後に、続けて貼り付けられるようにする
    if (held && !el.contains(el.doc.activeElement)) el.querySelector<HTMLElement>(`[data-zone="${this.zone ?? ""}"]`)?.focus({ preventScroll: true });
  }
  private shelf(zone: Zone, el: HTMLElement, { rows: top, view }: { rows: Row[]; view: View }, old?: { shown: number }): void {
    // 下端の帯は低いので、枝を閉じて始める
    const rows = branches(this.ctl.z, top, (k) => this.told.get(k), zone !== this.last());
    // 三角の無い行も字の位置をそろえる
    el.toggleClass("has-branches", rows.some((x) => x.can));
    const s: Shelf = { el, rows, shown: 0, view, top };
    this.shelves.set(zone, s);
    el.parentElement?.setCssProps({ "--folder-zones-count": String(rows.length), "--folder-zones-grow": String(rows.length > 5 ? Math.min(rows.length, 30) : 0) });
    this.more(s, Math.max(CHUNK, old?.shown ?? 0));
    el.addEventListener("scroll", () => {
      if (el.scrollTop + el.clientHeight > el.scrollHeight - 200) this.more(s);
    }, { passive: true });
  }
  private more(s: Shelf, n = CHUNK): void {
    if (s.shown >= s.rows.length) return;
    for (const b of s.rows.slice(s.shown, s.shown + n)) {
      this.twigs.set(b.row.key, b);
      const el = b.row.group ? this.group(s.el, b.row) : this.item(s.el, b.row);
      this.twist(el, b);
    }
    s.shown = Math.min(s.rows.length, s.shown + n);
    this.mark();
  }
  /** 名前が途中で切れているか、期限の日付を隠している項目では、説明を待たせずに出す。Obsidian は、この後で待ち時間を読む */
  private hurry(at: HTMLElement): void {
    const el = at.closest<HTMLElement>("[data-key], [data-group]");
    if (!el) return;
    const name = el.querySelector(".folder-zones-name");
    const due = el.querySelector<HTMLElement>(".folder-zones-due");
    if ((name && name.scrollWidth > name.clientWidth) || (due && !due.isShown())) el.setAttribute("data-tooltip-delay", "1");
    else el.removeAttribute("data-tooltip-delay");
  }
  /** 枝を開閉する三角 */
  private twist(el: HTMLElement, b: Branch): void {
    el.setCssProps({ "--folder-zones-depth": String(b.depth) });
    const x = el.createSpan({ cls: "folder-zones-twist", prepend: true });
    el.toggleClass("is-wide", b.open || b.depth > 0);
    if (!b.can) return;
    el.setAttribute("aria-expanded", String(b.open));
    setIcon(x, "chevron-right");
    x.toggleClass("is-open", b.open);
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggle(b);
    });
    x.addEventListener("dblclick", (e) => e.stopPropagation());
  }
  /** 作ったサブフォルダが見えるように、親の枝を開く */
  private unfoldRow(key: string): void {
    this.told.delete(key);
    this.told.set(key, true);
    this.ctl.z.env.bulk.set(OPEN, [...this.told].slice(-500));
    this.render();
  }
  /** 作ったものを選んで見せる。まとまりの中に入ったら、そのまとまりを選ぶ */
  private show(path: string): void {
    this.render();
    const { z } = this.ctl;
    const holds = (r: Row): boolean => r.item?.path === path || (!!r.group && !!contents(z, groupLoc(r.group))?.some((s) => s.rows.some((x) => x.item?.path === path)));
    for (const [zone, s] of this.shelves) {
      const n = s.rows.findIndex((b) => holds(b.row));
      const key = s.rows[n]?.row.key;
      if (key === undefined) continue;
      if (n >= s.shown) this.more(s, n + 1 - s.shown);
      if (zone === this.last()) this.unfold();
      this.picked = new Set([key]);
      this.ctl.select(this, this.chosen());
      this.focusKey(key);
      this.contentEl.querySelector(".is-selected")?.scrollIntoView({ block: "nearest" });
      return;
    }
  }
  private toggle(b: Branch): void {
    // 閉じると、選んだままの枝が見えなくなる。見えないものに操作が働かないよう、選択から外す
    if (b.open) this.drop(b);
    this.told.delete(b.row.key);
    this.told.set(b.row.key, !b.open);
    this.ctl.z.env.bulk.set(OPEN, [...this.told].slice(-500));
    this.render();
    this.focusKey(b.row.key);
  }
  /** フォルダの名前が変わっても、開閉を引き継ぐ */
  renamed(at: (p: string) => string): void {
    const l = [...this.told];
    this.told.clear();
    for (const [k, on] of l) this.told.set(at(k), on);
    this.ctl.z.env.bulk.set(OPEN, [...this.told].slice(-500));
  }
  private drop(b: Branch): void {
    const l = [...this.shelves.values()].find((s) => s.rows.includes(b))?.rows ?? [];
    let gone = false;
    for (let i = l.indexOf(b) + 1; i > 0 && i < l.length && (l[i]?.depth ?? 0) > b.depth; i++) gone = this.picked.delete(l[i]?.row.key ?? "") || gone;
    if (gone) this.ctl.select(this, this.chosen());
  }
  private header(el: HTMLElement): void {
    const { ctl } = this;
    const z = ctl.z;
    const head = el.createDiv({ cls: "folder-zones-header" });
    head.createEl("h2", { text: "Folder Zones" });
    const badge = (n: number, text: string, icon: string, loc: Loc, cls = ""): void => {
      if (!n) return;
      const b = head.createEl("button", { cls: `folder-zones-alert ${cls}` });
      setIcon(b.createSpan(), icon);
      b.createSpan({ text: `${text} ${n}` });
      b.addEventListener("click", () => void ctl.openLoc(loc));
    };
    badge(z.conflicts().length, t("conflicts"), "alert-triangle", { kind: "conflicts" }, "is-warning");
    badge(new Set([...staleProjects(z), ...unsetProjects(z), ...orphans(z).flatMap((i) => i.obj ?? [])].map((o) => o.id)).size, t("review"), "list-checks", { kind: "review" });
    const tools = head.createDiv({ cls: "folder-zones-tools" });
    const button = (icon: string, label: string, run: () => unknown): void => {
      const b = tools.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
      setIcon(b, icon);
      b.addEventListener("click", () => void run());
    };
    if (Platform.isMobile) {
      button("trash-2", `${t("trash")} ${trashRoots(z).length}`, () => ctl.openLoc({ kind: "trash" }));
      button("panel-right", t("panel"), () => ctl.showPanel(true));
    }
    button("settings", t("settings"), () => ctl.shell.openSettings());
  }
  private warnings(el: HTMLElement): void {
    const { ctl } = this;
    const z = ctl.z;
    const bar = (text: string, action?: string, run?: () => unknown): void => {
      const d = el.createDiv({ cls: "folder-zones-bar", attr: { role: "status" } });
      d.createSpan({ cls: "folder-zones-bar-text", text });
      if (action && run) d.createEl("button", { text: action, cls: "mod-cta" }).addEventListener("click", () => void run());
    };
    if (z.engine.blocked) bar(t("warn.blocked"));
    if (z.settings.paused) bar(t("warn.paused"), t("resume"), async () => {
      await ctl.guard(() => resume(z));
      await ctl.shell.saveSettings();
      z.emit();
    });
    else if (!z.settings.setupDone && !z.settings.setupLater) bar(t("setup.needed"), t("setup.title"), () => ctl.shell.openSetup());
    if (z.engine.clockWarnings.size) bar(t("warn.clock", { names: [...z.engine.clockWarnings].join(", ") }));
    if (z.engine.badFiles.size) bar(t("warn.files", { names: [...z.engine.badFiles].join(", ") }));
  }
  private panel(parent: HTMLElement, zone: Zone, count: number, hint: HTMLElement): HTMLElement {
    const { ctl } = this;
    const loc: Loc = { kind: "zone", zone };
    const p = parent.createDiv({ cls: `folder-zones-panel is-${zone}`, attr: { role: "group", "aria-label": `${ZONE_NAME[zone]} ${count}`, "data-zone": zone, tabindex: "-1" } });
    const head = p.createDiv({ cls: "folder-zones-panel-head" });
    setIcon(head.createSpan({ cls: `folder-zones-icon is-${zone}` }), ZONE_ICON[zone]);
    if (!Platform.isMobile) {
      head.draggable = true;
      head.addEventListener("dragstart", (e) => ctl.startZone(e, zone));
      head.addEventListener("dragend", () => ctl.endDrag());
    }
    const title = head.createEl("button", { text: ZONE_NAME[zone], cls: "folder-zones-title" });
    head.createSpan({ text: String(count), cls: "folder-zones-count" });
    if (zone !== "archives") {
      const add = head.createEl("button", { cls: "clickable-icon folder-zones-add", attr: { "aria-label": paired(t("add"), ZONE_NAME[zone]) } });
      setIcon(add, "plus");
      add.addEventListener("click", (e) => {
        e.stopPropagation();
        void ctl.add(loc);
      });
    }
    if (ctl.settings.zoneNotes) p.createDiv({ text: t(`zone.${zone}`), cls: "folder-zones-desc", attr: { "aria-label": t(`zone.${zone}`), "data-tooltip-position": "bottom" } });
    p.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("[data-key]")) return;
      // 1列のときの下端のバーは、まず広げる
      if (p.hasClass("is-folded") && p.getBoundingClientRect().height <= 60) {
        this.folded = false;
        return p.removeClass("is-folded");
      }
      void ctl.openLoc(loc, isMod(e) ? "split" : false);
    });
    title.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && isMod(e)) void ctl.openLoc(loc, "split");
    });
    p.addEventListener("contextmenu", (e) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      const v = this.shelves.get(zone)?.view;
      const reset = v?.manual && v.order !== null ? v.order : null;
      fillMenu(new Menu(), [...newFolderActions(ctl, loc, (path) => this.show(path)), ...(reset === null ? [] : [{ group: "sort", title: t("sort.reset"), icon: "rotate-ccw", run: () => ctl.resetOrder(reset) }]), ...pasteActions(ctl, { to: { to: "zone", zone }, loc })]).showAtMouseEvent(e);
    });
    this.sortOn(p, zone, hint);
    dropOn(ctl, p, { to: "zone", zone }, hint, loc);
    this.swapOn(p, zone, hint);
    return p;
  }
  /** 行の間に落とすと並べ替え。ゾーンへの移動（dropOn）より先に見る */
  private sortOn(p: HTMLElement, zone: Zone, hint: HTMLElement): void {
    const { ctl } = this;
    let mark: HTMLElement | null = null;
    const clear = (): void => {
      mark?.removeClass("is-before", "is-after", "is-across");
      mark = null;
    };
    p.addEventListener("dragover", (e) => {
      clear();
      const s = this.slot(e, zone);
      if (!s) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      p.removeClass("is-drop");
      hint.removeClass("is-shown", "is-refused");
      mark = s.mark;
      mark.addClass(s.after ? "is-after" : "is-before");
      mark.toggleClass("is-across", s.across);
    }, { capture: true });
    p.addEventListener("dragleave", (e) => {
      if (!p.contains(e.relatedTarget as Node | null)) clear();
    });
    p.addEventListener("dragend", clear);
    p.addEventListener("drop", (e) => {
      const s = this.slot(e, zone);
      const { held } = this;
      clear();
      if (!s || !held) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      ctl.endDrag();
      const o = this.order(zone, held.up);
      if (o) void ctl.arrange(o.loc, o.rows, held.ids, orderId(s.to), s.after, o.view);
    }, { capture: true });
  }
  /** 並べ替えの元になる一覧。枝はサブフォルダだけを見せるが、順はフォルダの中身全部で持つ */
  private order(zone: Zone, up: Branch | null): { loc: Loc; rows: Row[]; view?: View } | null {
    const { z } = this.ctl;
    if (up?.row.group) {
      const loc = groupLoc(up.row.group);
      return { loc, rows: contents(z, loc)?.[0]?.rows ?? [] };
    }
    if (up) return up.row.item ? { loc: locOf(up.row.item), rows: insideOf(z, up.row.item) } : null;
    const s = this.shelves.get(zone);
    return s ? { loc: { kind: "zone", zone }, rows: s.top, view: s.view } : null;
  }
  private hold(rows: Row[]): void {
    this.held = null;
    const s = [...this.shelves].find(([, x]) => x.rows.some((b) => b.row.key === rows[0]?.key));
    if (!s) return;
    const [zone, { rows: all }] = s;
    const at = rows.map((r) => all.findIndex((b) => b.row.key === r.key));
    const up = upper(all, at[0] ?? -1);
    if (at.some((n) => n < 0 || upper(all, n) !== up)) return;
    const ids = new Set(rows.map(orderId));
    const among = new Set(this.order(zone, all[up] ?? null)?.rows.map(orderId));
    if ([...ids].every((id) => among.has(id))) this.held = { zone, up: all[up] ?? null, ids, among };
  }
  private slot(e: DragEvent, zone: Zone): Slot | null {
    const { held } = this;
    const s = this.shelves.get(zone);
    const at = e.target as HTMLElement;
    if (!held || !s || held.zone !== zone || this.ctl.drag?.pane !== this || dragMode(e) === "copy" || at.closest(".folder-zones-panel-head")) return null;
    const els = [...s.el.children] as HTMLElement[];
    const up = held.up ? s.rows.findIndex((b) => b.row.key === held.up?.row.key) : -1;
    if (held.up && up < 0) return null;
    // 枝の上にいるときは、つかんだものと同じ段の親で考える
    const level = (n: number): number => {
      let i = n;
      while (i >= 0 && upper(s.rows, i) !== up) i = upper(s.rows, i);
      return i;
    };
    /** 開いた枝の、いちばん下の行 */
    const end = (n: number): number => {
      let i = n;
      while (i + 1 < s.shown && (s.rows[i + 1]?.depth ?? 0) > (s.rows[n]?.depth ?? 0)) i++;
      return i;
    };
    const on = els.indexOf(at.closest<HTMLElement>("[data-key], [data-group]") as HTMLElement);
    let n = level(on);
    if (on < 0) {
      // 余白では、いちばん近い項目の隣。枝をつかんでいるときは、ゾーンへの切り出しに譲る
      if (held.up) return null;
      const far = (el: HTMLElement): number => {
        const b = el.getBoundingClientRect();
        return Math.hypot(Math.max(b.left - e.clientX, 0, e.clientX - b.right), Math.max(b.top - e.clientY, 0, e.clientY - b.bottom));
      };
      let best = Infinity;
      for (const [i, el] of els.entries()) {
        const d = i < s.shown ? far(el) : Infinity;
        if (d < best) [best, n] = [d, level(i)];
      }
    }
    const to = s.rows[n]?.row;
    const [first, last] = [els[n], els[end(n)]];
    if (!to || !first || !last || !held.among.has(orderId(to))) return null;
    const [a, b] = [first.getBoundingClientRect(), last.getBoundingClientRect()];
    // 下端の帯では、枝の無い項目が横に並ぶ
    const across = zone === this.last() && !first.hasClass("is-wide");
    const after = across ? e.clientX > (a.left + a.right) / 2 !== first.doc.body.hasClass("mod-rtl") : e.clientY > (a.top + b.bottom) / 2;
    return { to, after, mark: after ? last : first, across };
  }
  /** 見出しをつかんで別のゾーンに落とすと、2つの位置が入れ替わる */
  private swapOn(p: HTMLElement, zone: Zone, hint: HTMLElement): void {
    const { ctl } = this;
    const clear = (): void => {
      p.removeClass("is-drop");
      hint.removeClass("is-shown", "is-refused");
    };
    p.addEventListener("dragover", (e) => {
      if (!ctl.zone || ctl.zone === zone) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      p.addClass("is-drop");
      hint.setText(t("swap.with", { a: ZONE_NAME[ctl.zone], b: ZONE_NAME[zone] }));
      hint.addClass("is-shown");
    });
    p.addEventListener("drop", (e) => {
      if (!ctl.zone) return;
      e.preventDefault();
      e.stopPropagation();
      clear();
      void ctl.swapZones(zone);
    });
  }
  private group(parent: HTMLElement, r: Row): HTMLElement {
    const b = parent.createEl("button", { cls: "folder-zones-mini", attr: { "aria-label": nameOf(r), "data-group": r.key } });
    this.groups.set(r.key, r);
    putIcon(b, r);
    b.createSpan({ text: nameOf(r), cls: "folder-zones-name" });
    putBadges(b.createSpan({ cls: "folder-zones-sub" }), this.ctl.z, r);
    b.draggable = !Platform.isMobile;
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!this.picked.has(r.key)) this.picked = new Set([r.key]);
      this.ctl.select(this, this.chosen());
      fillMenu(new Menu(), actionsFor(this.ctl, this.chosen(), null, { spot: this.spot(r) })).showAtMouseEvent(e);
    });
    b.addEventListener("dragstart", (e) => this.carry(e, this.picked.has(r.key) ? this.chosen() : [r]));
    b.addEventListener("dragend", () => this.ctl.endDrag());
    b.addEventListener("focus", () => (this.focused = r.key));
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isMod(e) && !Platform.isMobile) {
        this.picked.has(r.key) ? this.picked.delete(r.key) : this.picked.add(r.key);
        return this.ctl.select(this, this.chosen());
      }
      if (r.group) void this.ctl.openLoc({ kind: "group", zone: r.group.zone, by: r.group.by, value: r.group.value });
    });
    return b;
  }
  private item(parent: HTMLElement, r: Row): HTMLElement {
    const { ctl } = this;
    this.rows.set(r.key, r);
    const el = parent.createDiv({ cls: "folder-zones-mini", attr: { "data-key": r.key, role: "button", tabindex: "0", "aria-label": labelOf(r, ctl.z), "data-tooltip-position": "top" } });
    putIcon(el, r);
    putDue(el, el.createSpan({ text: nameOf(r), cls: "folder-zones-name" }), r, ctl.z);
    putBadges(el.createSpan({ cls: "folder-zones-sub" }), ctl.z, r);
    el.draggable = !Platform.isMobile;
    const chosen = (): Row[] => this.chosen();
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      if (Platform.isMobile) return void ctl.openItem(r.item as NonNullable<Row["item"]>);
      if (isMod(e)) this.picked.has(r.key) ? this.picked.delete(r.key) : this.picked.add(r.key);
      else this.picked = new Set([r.key]);
      this.focused = r.key;
      // 余白を押したときは、ブラウザーはフォーカスを移さない
      el.focus({ preventScroll: true });
      // サイドパネルが開いて幅が狭くなると、下端の帯は畳まれる。選んだ項目を隠さない
      if (el.closest(".is-strip")) this.unfold();
      ctl.select(this, chosen());
    });
    el.addEventListener("focus", () => (this.focused = r.key));
    el.addEventListener("dblclick", (e) => r.item && void ctl.openItem(r.item, isMod(e)));
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!this.picked.has(r.key)) this.picked = new Set([r.key]);
      ctl.select(this, chosen());
      fillMenu(new Menu(), actionsFor(ctl, chosen(), null, { spot: this.spot(r), unfold: () => this.unfoldRow(r.key) })).showAtMouseEvent(e);
    });
    el.addEventListener("dragstart", (e) => {
      if (!e.dataTransfer) return;
      if (!this.picked.has(r.key)) this.picked = new Set([r.key]);
      ctl.select(this, chosen());
      this.carry(e, chosen());
    });
    el.addEventListener("dragend", () => ctl.endDrag());
    return el;
  }
  private chosen(): Row[] {
    return [...this.picked].flatMap((k) => this.rows.get(k) ?? this.groups.get(k) ?? []);
  }
  private listenSweep(): void {
    const el = this.contentEl;
    const keyOf = (x: HTMLElement): string => x.dataset.key ?? x.dataset.group ?? "";
    const cells = (): HTMLElement[] => [...el.querySelectorAll<HTMLElement>("[data-key], [data-group]")];
    listenSweep(el, {
      canvas: () => el,
      from: (e) => {
        const at = e.target as HTMLElement;
        // 棚のスクロールバー
        if (at.scrollHeight > at.clientHeight && e.offsetX > at.clientWidth) return false;
        const c = at.closest<HTMLElement>("[data-key], [data-group]");
        if (c && at.closest(".folder-zones-twist svg, .folder-zones-twist:not(:empty)")) return false;
        return c ? !this.picked.has(keyOf(c)) && !onHandle(c, e) : !at.closest("button, a, input, .folder-zones-panel-head");
      },
      selected: () => [...this.picked],
      touched: (b) => {
        const o = el.getBoundingClientRect();
        return cells().filter((c) => {
          const r = c.getBoundingClientRect();
          // スクロールして隠れている項目は選ばない
          const p = (c.parentElement ?? c).getBoundingClientRect();
          const [l, right] = [r.left - o.left, r.right - o.left];
          const [t, bottom] = [Math.max(r.top, p.top) - o.top + el.scrollTop, Math.min(r.bottom, p.bottom) - o.top + el.scrollTop];
          return bottom > t && l < b.r && right > b.l && t < b.b && bottom > b.t;
        }).map(keyOf);
      },
      show: (keys) => {
        this.picked = new Set(keys);
        this.ctl.selected = { pane: this, rows: this.chosen() };
        this.mark();
      },
      done: (keys) => {
        this.picked = new Set(keys);
        this.ctl.select(this, this.chosen());
        const last = keys[keys.length - 1];
        if (last) cells().find((c) => keyOf(c) === last)?.focus({ preventScroll: true });
      },
    });
  }
  /** 上下の方向キー。同じゾーンの中を進み、端まで来たら隣のゾーンへ移る */
  private step(from: HTMLElement | null, d: 1 | -1): boolean {
    const zoneOf = (x: HTMLElement): string | undefined => x.closest<HTMLElement>("[data-zone]")?.dataset.zone;
    const cells = (): HTMLElement[] => [...this.contentEl.querySelectorAll<HTMLElement>("[data-key], [data-group]")];
    // 後からポインタを乗せたゾーンがあれば、そこから始める
    const other = this.over && (!from || zoneOf(from) !== this.over) ? this.over : null;
    this.over = null;
    let to: HTMLElement | undefined;
    if (from && !other) {
      const zone = zoneOf(from) as Zone;
      const shelf = this.shelves.get(zone);
      const at = from.getBoundingClientRect();
      const next = (): HTMLElement | undefined => {
        const far = (x: HTMLElement): number => {
          const b = x.getBoundingClientRect();
          return Math.abs(b.top - at.top) * 1000 + Math.abs(b.left - at.left);
        };
        return cells().filter((x) => zoneOf(x) === zone && (x.getBoundingClientRect().top - at.top) * d > at.height / 2).sort((a, b) => far(a) - far(b))[0];
      };
      to = next();
      if (!to && d > 0 && shelf && shelf.shown < shelf.rows.length) {
        this.more(shelf);
        to = next();
      }
      const all = cells();
      if (!to) to = d > 0 ? all.slice(all.indexOf(from)).find((x) => zoneOf(x) !== zone) : all.slice(0, all.indexOf(from)).reverse().find((x) => zoneOf(x) !== zone);
    } else {
      const zone = other ?? this.zone;
      const shelf = zone && this.shelves.get(zone);
      if (!shelf) return false;
      if (zone === this.last()) this.unfold();
      // 今見えている中の、いちばん上から
      const top = shelf.el.getBoundingClientRect().top;
      to = cells().find((x) => zoneOf(x) === zone && x.getBoundingClientRect().top >= top - 1);
    }
    if (!to) return false;
    if (zoneOf(to) === this.last()) this.unfold();
    to.focus({ preventScroll: true });
    to.scrollIntoView({ block: "nearest" });
    return true;
  }
  private unfold(): void {
    this.folded = false;
    this.contentEl.querySelector(".is-folded")?.removeClass("is-folded");
  }
  /** 下端の帯にあるゾーン */
  private last(): Zone | undefined {
    return this.ctl.zones().pop();
  }
  private carry(e: DragEvent, from: Row[]): void {
    const rows = this.ctl.startDrag(from, null, this);
    if (!rows.length || !e.dataTransfer) return e.preventDefault();
    this.hold(from);
    e.dataTransfer.effectAllowed = "all";
    e.dataTransfer.setData(MIME, JSON.stringify({ keys: rows.map((x) => x.key) }));
    e.dataTransfer.setData("text/plain", this.ctl.linksFor(rows));
    const { win, doc } = this.contentEl;
    win.setTimeout(() => doc.body.addClass("folder-zones-dragging"));
  }
  private spot(r: Row): Spot {
    const zone = r.group?.zone ?? (r.item ? STATE_ZONE[r.item.state] : this.zone);
    const g = r.group;
    const inside = g?.by === "tag" && g.value ? { to: "tag" as const, tag: g.value, from: null } : r.item?.folder && !r.item.missing ? { to: "folder" as const, path: r.item.path } : null;
    return { to: zone ? { to: "zone", zone } : null, loc: null, inside };
  }
  private clipKey(k: string, at: HTMLElement | null): boolean {
    const { ctl } = this;
    if (k === "v") {
      if (!this.zone) return false;
      void ctl.paste({ to: "zone", zone: this.zone }, null);
      return true;
    }
    const g = this.groups.get(at?.closest<HTMLElement>("[data-group]")?.dataset.group ?? "");
    const one = this.rows.get(at?.closest<HTMLElement>("[data-key]")?.dataset.key ?? "");
    const picked = this.chosen();
    const own = g ?? one;
    const rows = own && !this.picked.has(own.key) ? [own] : picked;
    if (!rows.length) return false;
    ctl.copy(rows, null, k === "c" ? "copy" : "move");
    return true;
  }
  /** 選んだまま方向キーで進んだら、選択も付いていく */
  private carryPick(): void {
    if (!this.picked.size || !this.focused) return;
    this.picked = new Set([this.focused]);
    this.ctl.select(this, this.chosen());
  }
  private mark(): void {
    if (this.ctl.selected.pane !== this) this.picked.clear();
    for (const el of this.contentEl.querySelectorAll<HTMLElement>("[data-key], [data-group]")) el.toggleClass("is-selected", this.picked.has(el.dataset.key ?? el.dataset.group ?? ""));
  }
  private key(e: KeyboardEvent): void {
    const at = (e.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key;
    const r = at ? this.rows.get(at) : undefined;
    const { ctl } = this;
    const all = [...this.contentEl.querySelectorAll<HTMLElement>("[data-key], [data-group]")];
    const here = (e.target as HTMLElement).closest<HTMLElement>("[data-key], [data-group]");
    // フォーカスのある項目を選んでいないなら、その項目だけに働く
    const key = here?.dataset.key ?? here?.dataset.group;
    const chosen = key === undefined || this.picked.has(key) ? this.chosen() : r ? [r] : [];
    const mod = isMod(e);
    const zones: Record<string, Zone> = { 1: "projects", 2: "areas", 3: "resources", 4: "archives", 0: "unsorted" };
    const run = (fn: () => unknown): void => {
      e.preventDefault();
      e.stopPropagation();
      void fn();
    };
    if (mod && e.key.toLowerCase() === "z") return run(() => ctl.undo());
    if (mod && !e.altKey && !e.shiftKey && ["c", "x", "v"].includes(e.key.toLowerCase())) {
      if (this.clipKey(e.key.toLowerCase(), e.target as HTMLElement)) run(() => undefined);
      return;
    }
    if (e.key === "Escape" && this.picked.size) return run(() => ctl.select(null, []));
    const move = (d: number): void => run(() => {
      all[Math.max(0, Math.min(all.length - 1, all.findIndex((x) => x === here) + d))]?.focus();
      this.carryPick();
    });
    if (!mod && !e.altKey && !e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      if (this.step((e.target as HTMLElement).closest<HTMLElement>("[data-key], [data-group]"), e.key === "ArrowDown" ? 1 : -1)) run(() => this.carryPick());
      return;
    }
    // 右で枝を開き、左で閉じる。閉じるものが無ければ親へ戻る
    const twig = key === undefined ? undefined : this.twigs.get(key);
    if (twig && !mod && !e.altKey && !e.shiftKey) {
      if (e.key === "ArrowRight" && twig.can && !twig.open) return run(() => this.toggle(twig));
      if (e.key === "ArrowLeft" && twig.open) return run(() => this.toggle(twig));
      if (e.key === "ArrowLeft" && twig.depth) return run(() => {
        const l = [...this.shelves.values()].find((s) => s.rows.includes(twig))?.rows ?? [];
        const up = l.slice(0, l.indexOf(twig)).reverse().find((x) => x.depth < twig.depth);
        if (up) this.focusKey(up.row.key);
        this.carryPick();
      });
    }
    if (here && e.key === "ArrowRight") return move(1);
    if (here && e.key === "ArrowLeft") return move(-1);
    if (r && e.key === "Enter" && r.item) return run(() => ctl.openItem(r.item as NonNullable<Row["item"]>, mod));
    if (r && e.key === " ") return run(() => {
      this.picked.has(r.key) ? this.picked.delete(r.key) : this.picked.add(r.key);
      ctl.select(this, [...this.picked].flatMap((k) => this.rows.get(k) ?? []));
    });
    if (!chosen.length) return;
    if (e.key === "Delete" || (mod && e.key === "Backspace")) return run(() => ctl.trash(chosen));
    if (mod || e.altKey || e.shiftKey) return;
    if (e.key === "F2" && r?.item) return run(() => ctl.renameDialog(r.item as NonNullable<Row["item"]>));
    if (e.key.toLowerCase() === "m") return run(() => ctl.moveDialog(chosen, null));
    const zone = zones[e.key];
    if (zone) run(() => ctl.toZone(chosen, zone));
  }
}
/** 平らな一覧での親の位置。無ければ -1 */
function upper(rows: Branch[], n: number): number {
  const d = rows[n]?.depth ?? 0;
  for (let i = n - 1; i >= 0; i--) if ((rows[i]?.depth ?? 0) < d) return i;
  return -1;
}
/** 右下に固定するゴミ箱のボタン */
export function trashButton(ctl: Ctl, parent: HTMLElement, hint: HTMLElement | null): void {
  const n = trashRoots(ctl.z).length;
  const b = parent.createEl("button", { cls: "folder-zones-trash", attr: { "aria-label": `${t("trash")} ${n}` } });
  setIcon(b.createSpan(), "trash-2");
  if (n) b.createSpan({ text: String(n), cls: "folder-zones-count" });
  b.createSpan({ text: t("toTrash"), cls: "folder-zones-trash-label" });
  b.addEventListener("click", () => void ctl.openLoc({ kind: "trash" }));
  dropOn(ctl, b, { to: "trash" }, hint);
}
export { ZONES, badgeText };
