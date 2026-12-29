import { Keymap, Menu, Platform, Scope, setIcon, type ItemView } from "obsidian";
import type { Zone } from "../core/types";
import { ZONE_NAME, t, type Key } from "../i18n";
import { type Mode, type Target } from "../service/moves";
import { labelOf, nameOf, putBadges, putColumn, putDue, putIcon, type Col } from "./cells";
import { MIME, type Ctl, type Pane, type Verdict } from "./ctl";
import { actionsFor, fillMenu, newFolderActions, pasteActions, type Spot } from "./menu";
import { listenSweep, onHandle } from "./sweep";
import { orderId, type Loc, type Row, type Section } from "./places";

export interface Cell { key: string; row: Row; up: Row | null; depth: number; expandable: boolean; open: boolean }
interface Line { kind: "head" | "cols" | "tiles" | "row"; y: number; h: number; title?: Key; cells: Cell[] }
interface Slot { c: Cell; after: boolean }
export interface ListOptions {
  id: string;
  label: string;
  loc(): Loc | null;
  sections(): Section[];
  icons(): boolean;
  columns(): Col[];
  /** 展開したときの中身。展開できなければ null */
  kids(r: Row): Row[] | null;
  /** 展開できるか。閉じている行の中身まで作らずに済ませる */
  expandable(r: Row): boolean;
  open(r: Row, tab: boolean): void;
  /** 余白に落としたとき */
  background(): Target | null;
  tree?: boolean;
  /** 列の見出しを押したとき */
  onColumn?(c: Col | "name"): void;
  /** 行の右端に置くボタンなど */
  extra?(r: Row, el: HTMLElement): void;
  /** 手で並べ替えられる場所なら、その全部の並び。up は展開した行 */
  order?(up: Row | null): { loc: Loc; rows: Row[] } | null;
  empty(el: HTMLElement): void;
  expanded: Set<string>;
  onExpand?(): void;
}
const mobile = Platform.isMobile;
const TILE = mobile ? { w: 88, h: 108, gap: 8 } : { w: 96, h: 116, gap: 8 };
export const isMod = (e: MouseEvent | KeyboardEvent): boolean => (Platform.isMacOS ? e.metaKey : e.ctrlKey);
export const dragMode = (e: DragEvent): Mode => ((Platform.isMacOS ? e.altKey : e.ctrlKey) ? "copy" : "move");
/** 画面が前にあるのに中の要素がフォーカスを持たないときも、コピーと貼り付けのキーを受ける */
export function clipKeys(view: ItemView, inside: () => HTMLElement | null, run: (k: string) => boolean): void {
  view.scope = new Scope(view.app.scope);
  for (const k of ["c", "x", "v"]) view.scope.register(["Mod"], k, (e) => {
    const at = e.target as HTMLElement;
    // 中の要素は、自分の keydown で受ける。文字を選んでいるときは、その文字のコピーに譲る
    if (e.isComposing || isField(e) || inside()?.contains(at) || (k !== "v" && !!at.win.getSelection()?.toString())) return;
    return run(k) ? false : undefined;
  });
}
const isField = (e: Event): boolean => (e.target as HTMLElement).matches?.("input, textarea, select, [contenteditable=true]");

/** 項目を並べる部品。ウィンドウとツリーが使う。見えている行だけを DOM にする */
export class ListPane implements Pane {
  readonly id: string;
  readonly el: HTMLElement;
  private readonly canvas: HTMLElement;
  private readonly hint: HTMLElement;
  private lines: Line[] = [];
  private cells: Cell[] = [];
  private perRow = 1;
  readonly marked = new Set<string>();
  private focused: string | null = null;
  /** 並んだら選ぶ、作ったばかりのものの場所 */
  private wanted: string | null = null;
  private anchor: string | null = null;
  /** 開いているノートの行（ツリー） */
  private current: string | null = null;
  private editing = false;
  private frame = 0;
  private resized = 0;
  /** つかんでいる項目。同じ親のものだけのときに、並べ替えられる */
  private held: { up: string | null; ids: Set<string>; among: Set<string> } | null = null;
  private shown = "";
  /** モバイルで長押しした後の、選ぶ状態 */
  picking = false;
  onPicking: () => void = () => undefined;
  private readonly watcher: ResizeObserver;

  constructor(readonly ctl: Ctl, parent: HTMLElement, private readonly o: ListOptions) {
    this.id = o.id;
    this.el = parent.createDiv({ cls: `folder-zones-list${o.tree ? " is-tree" : ""}`, attr: { "aria-label": o.label, "aria-multiselectable": "true", tabindex: "-1" } });
    this.canvas = this.el.createDiv({ cls: "folder-zones-canvas" });
    this.hint = parent.createDiv({ cls: "folder-zones-hint", attr: { "aria-hidden": "true" } });
    this.el.addEventListener("scroll", () => this.soon(), { passive: true });
    this.watcher = new ResizeObserver(() => {
      // 観察の中で作り直すと「ループ」と警告されるので、次のフレームに回す
      this.el.win.cancelAnimationFrame(this.resized);
      this.resized = this.el.win.requestAnimationFrame(() => this.render());
    });
    this.watcher.observe(this.el);
    this.listen();
  }
  destroy(): void {
    this.watcher.disconnect();
    this.el.win.cancelAnimationFrame(this.frame);
    this.el.win.cancelAnimationFrame(this.resized);
    if (this.ctl.selected.pane === this) this.ctl.select(null, []);
  }
  loc(): Loc | null {
    return this.o.loc();
  }

  // ---- 並べる ----
  render(): void {
    if (this.editing || !this.el.isConnected) return;
    const icons = this.o.icons();
    const width = this.el.clientWidth;
    this.el.setAttr("role", this.o.tree ? "tree" : icons ? "grid" : "treegrid");
    this.el.toggleClass("is-icons", icons);
    const rowH = this.o.tree ? (mobile ? 44 : 26) : mobile ? 44 : 28;
    this.perRow = icons ? Math.max(1, Math.floor((width - 16 + TILE.gap) / (TILE.w + TILE.gap))) : 1;
    const held = this.canvas.contains(this.el.doc.activeElement);
    const was = this.cells.findIndex((c) => c.key === this.focused);
    this.lines = [];
    this.cells = [];
    let y = icons ? 8 : 0;
    const line = (l: Omit<Line, "y">): void => {
      this.lines.push({ ...l, y });
      y += l.h;
    };
    const sections = this.o.sections();
    if (!icons && !this.o.tree && sections.some((s) => s.rows.length)) line({ kind: "cols", h: 28, cells: [] });
    const walk = (rows: Row[], depth: number, up: Row | null): void => {
      for (const row of rows) {
        const expandable = !icons && this.o.expandable(row);
        const cell: Cell = { key: row.key, row, up, depth, expandable, open: expandable && this.o.expanded.has(row.key) };
        this.cells.push(cell);
        line({ kind: "row", h: rowH, cells: [cell] });
        if (cell.open) walk(this.o.kids(row) ?? [], depth + 1, row);
      }
    };
    for (const s of sections) {
      if (s.title) line({ kind: "head", h: 32, title: s.title, cells: [] });
      if (!icons) walk(s.rows, 0, null);
      else for (let i = 0; i < s.rows.length; i += this.perRow) {
        const cells = s.rows.slice(i, i + this.perRow).map((row): Cell => ({ key: row.key, row, up: null, depth: 0, expandable: false, open: false }));
        this.cells.push(...cells);
        line({ kind: "tiles", h: TILE.h + TILE.gap, cells });
      }
    }
    const keys = new Set(this.cells.map((c) => c.key));
    const lost = [...this.marked].filter((k) => !keys.has(k));
    lost.forEach((k) => this.marked.delete(k));
    // 消えた項目の位置に来たものへ移す。先頭からやり直しにならないように
    if (this.focused && !keys.has(this.focused)) this.focused = this.cells[Math.min(Math.max(0, was), this.cells.length - 1)]?.key ?? null;
    this.canvas.setCssProps({ "--folder-zones-height": `${y + (this.o.tree ? 4 : 64)}px` });
    this.el.toggleClass("is-empty", !this.cells.length);
    this.shown = "";
    this.paint();
    if (held && !this.canvas.contains(this.el.doc.activeElement)) this.el.focus({ preventScroll: true });
    if (this.ctl.selected.pane === this) {
      // 中身が新しくなったので、詳細にも新しい値を渡す
      this.ctl.selected = { pane: this, rows: this.selectedRows() };
      if (lost.length) this.ctl.select(this, this.selectedRows());
    }
    this.showWanted();
  }
  private soon(): void {
    this.el.win.cancelAnimationFrame(this.frame);
    this.frame = this.el.win.requestAnimationFrame(() => this.paint());
  }
  private paint(): void {
    if (this.editing) return;
    const top = this.el.scrollTop - 200;
    const bottom = this.el.scrollTop + this.el.clientHeight + 200;
    let a = 0;
    let b = this.lines.length;
    // 二分探索で最初に見える行を探す
    while (a < b) {
      const m = (a + b) >> 1;
      const l = this.lines[m] as Line;
      if (l.y + l.h < top) a = m + 1;
      else b = m;
    }
    let end = a;
    while (end < this.lines.length && (this.lines[end] as Line).y < bottom) end++;
    const sign = `${a}-${end}`;
    if (sign === this.shown) return;
    this.shown = sign;
    const active = this.canvas.contains(this.el.doc.activeElement);
    this.canvas.empty();
    if (!this.cells.length) return this.o.empty(this.canvas.createDiv({ cls: "folder-zones-empty" }));
    for (let i = a; i < end; i++) this.line(this.lines[i] as Line, i);
    if (active) this.focusEl(this.focused);
  }
  private line(l: Line, index: number): void {
    const el = this.canvas.createDiv({ cls: `folder-zones-line is-${l.kind}`, attr: { "aria-rowindex": index + 1, role: this.o.tree ? "presentation" : "row" } });
    el.setCssProps({ "--folder-zones-y": `${l.y}px`, "--folder-zones-h": `${l.h}px` });
    if (l.kind === "head" && l.title) return void el.createEl("h3", { text: t(l.title) });
    if (l.kind === "cols") {
      for (const c of ["name" as const, ...this.o.columns()]) {
        const label = c === "extra" ? this.extraLabel() : t(`col.${c}`);
        const b = el.createEl("button", { cls: `folder-zones-col is-${c} clickable-icon`, text: label, attr: { role: "columnheader" } });
        b.addEventListener("click", () => this.o.onColumn?.(c));
      }
      return;
    }
    for (const c of l.cells) this.cell(el, c, l.kind === "tiles");
  }
  private extraLabel(): string {
    const l = this.o.loc();
    const z = l?.kind === "zone" || l?.kind === "group" ? l.zone : null;
    return z === "projects" ? t("col.lease") : z === "archives" ? t("col.archived") : z === "resources" ? t("col.refs") : "";
  }
  private cell(parent: HTMLElement, c: Cell, tile: boolean): void {
    const on = this.marked.has(c.key);
    const name = nameOf(c.row);
    const el = parent.createDiv({
      cls: `folder-zones-cell${on ? " is-selected" : ""}${this.current === c.key ? " is-current" : ""}${c.row.item?.missing ? " is-missing" : ""}${this.ctl.clip?.mode === "move" && this.ctl.clip.rows.some((r) => r.key === c.key) ? " is-cut" : ""}`,
      attr: {
        "data-key": c.key, tabindex: (this.focused ?? this.cells[0]?.key) === c.key ? "0" : "-1", role: this.o.tree ? "treeitem" : "gridcell", "aria-selected": String(on),
        ...(this.o.tree || c.expandable ? { "aria-level": String(c.depth + 1) } : {}), ...(c.expandable ? { "aria-expanded": String(c.open) } : {}),
      },
    });
    el.draggable = !mobile && !!(c.row.item || c.row.group || c.row.zone);
    if (!tile) {
      el.setCssProps({ "--folder-zones-depth": String(c.depth) });
      const twist = el.createSpan({ cls: "folder-zones-twist" });
      if (c.expandable) {
        setIcon(twist, "chevron-right");
        twist.toggleClass("is-open", c.open);
      }
    }
    putIcon(el, c.row);
    const label = el.createSpan({ cls: "folder-zones-name", text: name });
    if (!tile) putDue(el, label, c.row, this.ctl.z);
    if (tile || this.o.tree) {
      label.ariaLabel = labelOf(c.row);
      label.setAttr("data-tooltip-position", "top");
      putBadges(el.createSpan({ cls: "folder-zones-sub" }), this.ctl.z, c.row, tile);
    } else for (const col of this.o.columns()) putColumn(el.createSpan({ cls: `folder-zones-col is-${col}` }), this.ctl.z, c.row, col, this.ctl.z.host.now());
    if (!tile) this.o.extra?.(c.row, el);
  }

  // ---- 選択とフォーカス ----
  selectedRows(): Row[] {
    const seen = new Set<string>();
    return this.cells.filter((c) => this.marked.has(c.key) && !seen.has(c.key) && seen.add(c.key)).map((c) => c.row);
  }
  private mark(keys: string[], focus: string | null): void {
    this.wanted = null;
    this.marked.clear();
    keys.forEach((k) => this.marked.add(k));
    if (focus) this.focused = focus;
    this.repaint();
    this.ctl.select(this, this.selectedRows());
  }
  clear(): void {
    this.picking = false;
    this.onPicking();
    this.mark([], this.focused);
  }
  /** 別の場所を開いた */
  reset(): void {
    this.wanted = null;
    this.marked.clear();
    this.focused = this.anchor = null;
    if (this.picking) {
      this.picking = false;
      this.onPicking();
    }
    this.el.scrollTop = 0;
  }
  private repaint(): void {
    for (const el of this.canvas.querySelectorAll<HTMLElement>("[data-key]")) {
      const k = el.dataset.key ?? "";
      el.toggleClass("is-selected", this.marked.has(k));
      el.setAttr("aria-selected", String(this.marked.has(k)));
      el.tabIndex = k === this.focused ? 0 : -1;
    }
  }
  private focusEl(key: string | null): void {
    if (key) this.find(key)?.focus({ preventScroll: true });
  }
  private find(key: string): HTMLElement | null {
    return [...this.canvas.querySelectorAll<HTMLElement>("[data-key]")].find((e) => e.dataset.key === key) ?? null;
  }
  focusKey(key: string, select = true): void {
    const l = this.lines.find((x) => x.cells.some((c) => c.key === key));
    if (!l) return;
    this.focused = key;
    const [top, h] = [this.el.scrollTop, this.el.clientHeight];
    if (l.y < top) this.el.scrollTop = l.y;
    else if (l.y + l.h > top + h) this.el.scrollTop = l.y + l.h - h;
    this.shown = "";
    this.paint();
    this.focusEl(key);
    if (select) this.mark([key], key);
  }
  /** フォーカスは奪わずに、見える位置まで動かして選ぶ */
  reveal(key: string): void {
    this.current = key;
    const l = this.lines.find((x) => x.cells.some((c) => c.key === key));
    if (!l) return;
    if (l.y < this.el.scrollTop || l.y + l.h > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = Math.max(0, l.y - this.el.clientHeight / 2);
    this.shown = "";
    this.paint();
  }
  private cellOf(e: Event): Cell | null {
    const k = (e.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key;
    return this.cells.find((c) => c.key === k) ?? null;
  }
  private pickRange(to: string): string[] {
    const keys = this.cells.map((c) => c.key);
    if (this.anchor === null || !keys.includes(this.anchor)) this.anchor = to;
    const [i, j] = [keys.indexOf(this.anchor), keys.indexOf(to)].sort((x, y) => x - y);
    return keys.slice(Math.max(0, i ?? 0), (j ?? 0) + 1);
  }
  private toggle(c: Cell, open = !c.open): void {
    if (!c.expandable) return;
    if (open) this.o.expanded.add(c.key);
    else this.o.expanded.delete(c.key);
    this.o.onExpand?.();
    this.render();
    this.focusEl(this.focused);
  }

  // ---- 出来事 ----
  private listen(): void {
    const { el } = this;
    let pressed: { timer: number; long: boolean } | null = null;
    let last: { key: string; at: number } | null = null;
    // まとまりは1回で開く。続けて押した2打目が、入れ替わった中身に当たらないようにする
    let opened = 0;
    const second = (): boolean => !this.o.tree && Date.now() - opened < 500;
    el.addEventListener("click", (e) => {
      if (second()) return;
      if (this.editing || isField(e) || (e.target as HTMLElement).closest("button")) return;
      const c = this.cellOf(e);
      if (!c) {
        if (e.target === el || e.target === this.canvas) this.clear();
        return;
      }
      if (c.expandable && (e.target as HTMLElement).closest(".folder-zones-twist")) return this.toggle(c);
      if (mobile) {
        if (!this.picking) return c.expandable ? this.toggle(c) : this.o.open(c.row, false);
        this.marked.has(c.key) ? this.marked.delete(c.key) : this.marked.add(c.key);
        // 何も選ばなくなったら、押せば開く状態に戻す
        return this.marked.size ? this.mark([...this.marked], c.key) : this.clear();
      }
      if (c.row.group && !isMod(e) && !e.shiftKey) {
        opened = Date.now();
        this.focusEl(c.key);
        return this.o.open(c.row, false);
      }
      const again = this.marked.size === 1 && this.marked.has(c.key) && last?.key === c.key && Date.now() - last.at > 600 && Date.now() - last.at < 5000;
      last = { key: c.key, at: Date.now() };
      if (isMod(e)) {
        this.marked.has(c.key) ? this.marked.delete(c.key) : this.marked.add(c.key);
        this.anchor = c.key;
        this.mark([...this.marked], c.key);
      } else if (e.shiftKey) this.mark(this.pickRange(c.key), c.key);
      else {
        this.anchor = c.key;
        this.mark([c.key], c.key);
        if (again && (e.target as HTMLElement).closest(".folder-zones-name")) return this.rename(c.row);
      }
      this.focusEl(c.key);
    });
    el.addEventListener("dblclick", (e) => {
      if (second()) return;
      const c = this.cellOf(e);
      if (!c || this.editing || mobile || (e.target as HTMLElement).closest("button, .folder-zones-twist")) return;
      last = null;
      this.enter(c, isMod(e));
    });
    el.addEventListener("contextmenu", (e) => {
      const c = this.cellOf(e);
      e.preventDefault();
      if (mobile) return;
      if (c && !this.marked.has(c.key)) this.mark([c.key], c.key);
      if (c) return void this.menu(c).showAtMouseEvent(e);
      const blank = [...newFolderActions(this.ctl, this.o.loc(), (path) => this.show(path)), ...pasteActions(this.ctl, this.spot(null))];
      if (blank.length) fillMenu(new Menu(), blank).showAtMouseEvent(e);
    });
    el.addEventListener("auxclick", (e) => {
      const c = this.cellOf(e);
      if (c && e.button === 1) this.o.open(c.row, true);
    });
    if (mobile) {
      el.addEventListener("touchstart", (e) => {
        const c = this.cellOf(e);
        if (!c) return;
        const p = { long: false, timer: el.win.setTimeout(() => {
          p.long = true;
          this.picking = true;
          this.onPicking();
          this.marked.add(c.key);
          this.mark([...this.marked], c.key);
        }, 500) };
        pressed = p;
      }, { passive: true });
      for (const n of ["touchend", "touchmove", "touchcancel"] as const) el.addEventListener(n, (e) => {
        if (!pressed) return;
        el.win.clearTimeout(pressed.timer);
        // 長押しで選んだ指を離したときに、開いてしまわないようにする
        if (n === "touchend" && pressed.long) e.preventDefault();
        pressed = null;
      });
    }
    el.addEventListener("keydown", (e) => this.key(e));
    this.listenDrag();
    if (!mobile) this.listenMarquee();
  }
  private menu(c: Cell): Menu {
    return fillMenu(new Menu(), actionsFor(this.ctl, this.selectedRows(), this.o.loc(), { rename: (r) => this.rename(r), spot: this.spot(c), unfold: () => c.expandable && this.toggle(c, true), made: (path) => {
      if (c.expandable) this.toggle(c, true);
      this.show(path);
    } }));
  }
  /** 作ったものを選んで見せる。一覧に届くのは後なので、並ぶまで覚えておく */
  private show(path: string): void {
    this.wanted = path;
    this.showWanted();
  }
  private showWanted(): void {
    const c = this.wanted === null ? undefined : this.lines.flatMap((l) => l.cells).find((x) => x.row.item?.path === this.wanted);
    if (!c) return;
    this.wanted = null;
    this.focusKey(c.key);
  }
  /** その行のところで貼り付けたときの行き先 */
  private spot(c: Cell | null): Spot {
    const own = c ? this.cellTarget(c.row) : null;
    const loc = this.o.loc();
    if (!this.o.tree) return { to: this.o.background(), loc, inside: own };
    if (c && !c.row.item) return { to: own, loc };
    const up = this.holder(c);
    return { to: up ? this.cellTarget(up.row) : null, loc, inside: own };
  }
  /** コピー、切り取り、貼り付け。画面にフォーカスが無いときは、ビューの側から呼ぶ */
  clipKey(k: string): boolean {
    const { ctl } = this;
    const c = this.cells.find((x) => x.key === this.focused) ?? null;
    const rows = this.marked.size || !c ? this.selectedRows() : [c.row];
    if (k === "c" || k === "x") {
      if (!rows.some((r) => r.item || r.group)) return false;
      ctl.copy(rows, this.o.loc(), k === "c" ? "copy" : "move");
      return true;
    }
    const s = this.spot(c);
    // ツリーでは選んだフォルダの中へ。コピーした当人を選んだままなら、その隣へ
    const self = !!c && !!ctl.clip?.rows.some((r) => r.item?.key === c.row.item?.key);
    void ctl.paste((this.o.tree && rows.length === 1 && !self ? s.inside : null) ?? s.to, s.loc);
    return true;
  }
  private enter(c: Cell, tab: boolean): void {
    if (this.o.tree && c.expandable && !tab) return this.toggle(c);
    this.o.open(c.row, tab);
  }
  private key(e: KeyboardEvent): void {
    if (this.editing || isField(e) || e.isComposing) return;
    // 行の中のボタンは、ボタンとして押させる
    if ((e.key === "Enter" || e.key === " ") && (e.target as HTMLElement).closest("button")) return;
    const { ctl } = this;
    const loc = this.o.loc();
    const i = this.cells.findIndex((c) => c.key === this.focused);
    const c = this.cells[i];
    const rows = this.selectedRows();
    const go = (n: number): void => {
      const to = this.cells[Math.max(0, Math.min(this.cells.length - 1, n))];
      if (!to) return;
      if (e.shiftKey) {
        const keys = this.pickRange(to.key);
        this.focusKey(to.key, false);
        this.mark(keys, to.key);
      } else {
        this.anchor = to.key;
        this.focusKey(to.key);
      }
    };
    const done = (): void => {
      e.preventDefault();
      e.stopPropagation();
    };
    const mod = isMod(e);
    const icons = this.o.icons();
    const zones: Record<string, Zone> = { 1: "projects", 2: "areas", 3: "resources", 4: "archives", 0: "unsorted" };
    if (mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "enter" && c) return done(), this.enter(c, true);
      if (k === "a") return done(), this.mark(this.cells.filter((x) => x.row.item).map((x) => x.key), this.focused);
      if (k === "z") return done(), void ctl.undo();
      if (!e.shiftKey && (k === "c" || k === "x" || k === "v")) return this.clipKey(k) ? done() : undefined;
      if (k === "backspace") return done(), void ctl.trash(rows, loc);
      return;
    }
    if (e.altKey) return;
    switch (e.key) {
      case "ArrowDown": return done(), icons ? this.vertical(1, go) : go(i + 1);
      case "ArrowUp": return done(), icons ? this.vertical(-1, go) : go(i < 0 ? 0 : i - 1);
      case "Home": return done(), go(0);
      case "End": return done(), go(this.cells.length - 1);
      case "ArrowRight":
        done();
        if (icons) return go(i + 1);
        return c?.expandable && !c.open ? this.toggle(c, true) : c?.open ? go(i + 1) : undefined;
      case "ArrowLeft": {
        done();
        if (icons) return go(i < 0 ? 0 : i - 1);
        if (c?.open) return this.toggle(c, false);
        for (let j = i - 1; j >= 0; j--) if ((this.cells[j]?.depth ?? 0) < (c?.depth ?? 0)) return go(j);
        return;
      }
      case " ":
        if (!c) return;
        done();
        this.marked.has(c.key) ? this.marked.delete(c.key) : this.marked.add(c.key);
        return this.mark([...this.marked], c.key);
      case "Enter": return c ? (done(), this.enter(c, false)) : undefined;
      case "Escape": return this.marked.size ? (done(), this.clear()) : undefined;
      case "F2": return rows.length === 1 && rows[0]?.item ? (done(), this.rename(rows[0])) : undefined;
      case "Delete": return rows.length ? (done(), void ctl.trash(rows, loc)) : undefined;
      case "ContextMenu": {
        const at = c && this.find(c.key)?.getBoundingClientRect();
        return at ? (done(), void this.menu(c).showAtPosition({ x: at.left + 24, y: at.bottom })) : undefined;
      }
    }
    if (!rows.length || e.shiftKey) return;
    if (e.key.toLowerCase() === "m") return done(), void ctl.moveDialog(rows, loc);
    const zone = zones[e.key];
    if (!zone) return;
    done();
    void ctl.toZone(rows, zone, loc);
  }
  private vertical(dir: 1 | -1, go: (n: number) => void): void {
    const li = this.lines.findIndex((l) => l.cells.some((c) => c.key === this.focused));
    const col = this.lines[li]?.cells.findIndex((c) => c.key === this.focused) ?? 0;
    for (let j = li + dir; j >= 0 && j < this.lines.length; j += dir) {
      const cells = (this.lines[j] as Line).cells;
      const to = cells[Math.min(col, cells.length - 1)];
      if (to) return go(this.cells.findIndex((c) => c.key === to.key));
    }
    if (li < 0) go(0);
  }
  /** その場でタイトルを直す */
  rename(r: Row): void {
    const i = r.item;
    const name = i && this.find(r.key)?.querySelector<HTMLElement>(".folder-zones-name");
    if (!i || !name || i.ref || i.state === "ARCHIVE") return;
    this.editing = true;
    name.empty();
    const input = name.createEl("input", { type: "text", value: i.name, cls: "folder-zones-rename", attr: { "aria-label": t("rename") } });
    input.select();
    input.focus();
    let closed = false;
    const end = async (save: boolean): Promise<void> => {
      if (closed) return;
      closed = true;
      const v = input.value;
      this.editing = false;
      if (save && v.trim() !== i.name) await this.ctl.renameTo(i, v);
      this.render();
      this.focusEl(this.focused);
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === "Enter") void end(true);
      else if (e.key === "Escape") void end(false);
    });
    input.addEventListener("blur", () => void end(true));
  }

  // ---- ドラッグ ----
  private cellTarget(r: Row): Target | null {
    if (r.zone) return { to: "zone", zone: r.zone };
    if (r.group) return r.group.by === "tag" ? { to: "tag", tag: r.group.value || null, from: null } : r.group.by === "area" ? { to: "area", area: r.group.value || null } : { to: "zone", zone: r.group.zone };
    const i = r.item;
    if (!i || i.missing) return null;
    if (i.folder) return { to: "folder", path: i.path };
    return i.root && i.obj && (i.obj.state === "PROJECT" || i.obj.state === "AREA") ? { to: "note", id: i.obj.id } : null;
  }
  /** ツリーで、その行を含む一番近い行 */
  private holder(c: Cell | null): Cell | null {
    for (let i = c ? this.cells.indexOf(c) - 1 : -1, d = c?.depth ?? 0; i >= 0 && d > 0; i--) {
      const up = this.cells[i];
      if (!up || up.depth >= d) continue;
      if (this.cellTarget(up.row)) return up;
      d = up.depth;
    }
    return null;
  }
  /** 同じ場所の中での並べ替えなら、その差し込み先。端は並べ替え、中に入れられるものの中央は移動 */
  private slot(e: DragEvent): Slot | null {
    const { held } = this;
    if (!held || this.ctl.drag?.pane !== this || dragMode(e) === "copy" || !this.o.order) return null;
    const same = (x: Cell): boolean => (x.up?.key ?? null) === held.up && !x.row.item?.ref && held.among.has(orderId(x.row));
    const c = this.cellOf(e);
    if (!c) return held.up === null ? this.gap(e, same) : null;
    const box = this.find(c.key)?.getBoundingClientRect();
    if (!same(c) || !box) return null;
    const x = (e.clientX - box.left) / box.width;
    const f = !this.o.icons() ? (e.clientY - box.top) / box.height : this.el.doc.body.hasClass("mod-rtl") ? 1 - x : x;
    const own = held.ids.has(orderId(c.row)) ? null : this.cellTarget(c.row);
    const into = !!own && this.ctl.judgeDrag(own, "move", this.o.loc()).ok;
    if (into && f >= 0.3 && f <= 0.7) return null;
    // 開いた行の下端は中身との境目なので、後ろには置けない
    if (f > 0.5 && c.open) return into ? null : { c, after: false };
    return { c, after: f > 0.5 };
  }
  /** 項目の間や、最後の項目より後ろの余白 */
  private gap(e: DragEvent, same: (c: Cell) => boolean): Slot | null {
    const box = this.canvas.getBoundingClientRect();
    const y = e.clientY - box.top;
    const x = this.el.doc.body.hasClass("mod-rtl") ? box.right - e.clientX : e.clientX - box.left;
    const l = this.lines.find((n) => y >= n.y && y < n.y + n.h);
    const c = l?.kind === "tiles" ? l.cells[Math.max(0, Math.floor((x - 8 + TILE.gap / 2) / (TILE.w + TILE.gap)))] : undefined;
    if (c) return same(c) ? { c, after: x > 8 + l!.cells.indexOf(c) * (TILE.w + TILE.gap) + TILE.w / 2 } : null;
    const last = (l ? l.cells : this.cells).filter(same).pop();
    return last ? { c: last, after: true } : null;
  }
  private listenDrag(): void {
    const { el, ctl } = this;
    let over: HTMLElement | null = null;
    let spring: { key: string; timer: number } | null = null;
    const unmark = (): void => {
      over?.removeClass("is-drop", "is-refused", "is-before", "is-after");
      over = null;
      this.hint.removeClass("is-shown", "is-refused");
    };
    const stop = (): void => {
      unmark();
      if (spring) el.win.clearTimeout(spring.timer);
      spring = null;
    };
    el.addEventListener("dragstart", (e) => {
      const c = this.cellOf(e);
      if (!c || !e.dataTransfer || this.editing) return e.preventDefault();
      if (c.row.zone) return ctl.startZone(e, c.row.zone);
      if (c.row.item && !this.marked.has(c.key)) this.mark([c.key], c.key);
      const own = this.marked.has(c.key) ? this.cells.filter((x) => this.marked.has(x.key)) : [c];
      const up = c.up?.key ?? null;
      const ids = new Set(own.map((x) => orderId(x.row)));
      // 参照や担当の Project は、同じ行の下に並んでいても、手で並べる一覧には入らない
      const among = new Set(own.every((x) => (x.up?.key ?? null) === up && !x.row.item?.ref) ? this.o.order?.(c.up)?.rows.map(orderId) : []);
      this.held = [...ids].every((id) => among.has(id)) ? { up, ids, among } : null;
      const rows = ctl.startDrag(this.marked.has(c.key) ? this.selectedRows() : [c.row], this.o.loc(), this);
      if (!rows.length) return e.preventDefault();
      e.dataTransfer.effectAllowed = "all";
      e.dataTransfer.setData(MIME, JSON.stringify({ keys: rows.map((r) => r.key), from: this.o.loc() }));
      e.dataTransfer.setData("text/plain", ctl.linksFor(rows));
      el.win.setTimeout(() => el.doc.body.addClass("folder-zones-dragging"));
    });
    el.addEventListener("dragend", () => {
      stop();
      ctl.endDrag();
      el.doc.body.removeClass("folder-zones-dragging");
    });
    const at = (e: DragEvent): { v: Verdict; target: Target; el: HTMLElement } | null => {
      let c = this.cellOf(e);
      let own = c ? this.cellTarget(c.row) : null;
      // ツリーのノートの上では、それが入っている場所に落とす
      if (!own && this.o.tree) {
        c = this.holder(c);
        own = c ? this.cellTarget(c.row) : null;
      }
      const target = own ?? this.o.background();
      if (!target) return null;
      return { target, v: ctl.judgeDrag(target, dragMode(e), this.o.loc()), el: own && c ? (this.find(c.key) ?? el) : el };
    };
    el.addEventListener("dragover", (e) => {
      if (ctl.zone) {
        const to = this.cellOf(e)?.row.zone;
        unmark();
        if (!to || to === ctl.zone) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        over = this.find(`zone:${to}`);
        over?.addClass("is-drop");
        this.hint.setText(t("swap.with", { a: ZONE_NAME[ctl.zone], b: ZONE_NAME[to] }));
        return this.hint.addClass("is-shown");
      }
      if (!ctl.drag) return;
      const c = this.cellOf(e);
      const to = this.slot(e);
      if (to) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        stop();
        over = this.find(to.c.key);
        over?.addClass(to.after ? "is-after" : "is-before");
        return;
      }
      if (c?.expandable && !c.open && spring?.key !== c.key) {
        if (spring) el.win.clearTimeout(spring.timer);
        spring = { key: c.key, timer: el.win.setTimeout(() => this.toggle(c, true), 700) };
      } else if (spring && c?.key !== spring.key) {
        el.win.clearTimeout(spring.timer);
        spring = null;
      }
      const x = at(e);
      if (over !== x?.el) unmark();
      if (!x) return;
      over = x.el;
      over.toggleClass("is-drop", x.v.ok);
      this.hint.setText(x.v.text);
      this.hint.toggleClass("is-refused", !x.v.ok);
      this.hint.toggleClass("is-shown", !!x.v.text);
      if (x.v.ok) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = dragMode(e);
      } else if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
    });
    el.addEventListener("dragleave", (e) => {
      if (!el.contains(e.relatedTarget as Node | null)) stop();
    });
    el.addEventListener("drop", (e) => {
      if (ctl.zone) {
        const zone = this.cellOf(e)?.row.zone;
        stop();
        e.preventDefault();
        e.stopPropagation();
        return void (zone ? ctl.swapZones(zone) : ctl.endDrag());
      }
      const d = ctl.drag;
      const to = this.slot(e);
      const x = d && !to ? at(e) : null;
      stop();
      el.doc.body.removeClass("folder-zones-dragging");
      if (!d) return;
      e.preventDefault();
      e.stopPropagation();
      const l = this.o.loc();
      ctl.endDrag();
      if (to) {
        const o = this.o.order?.(to.c.up);
        return void (o && this.held && ctl.arrange(o.loc, o.rows, this.held.ids, orderId(to.c.row), to.after));
      }
      if (x?.v.ok) void ctl.perform(d.rows, d.loc, x.target, dragMode(e), l);
    });
  }
  /** 空いた所からのドラッグで囲んで選ぶ */
  private listenMarquee(): void {
    listenSweep(this.el, {
      canvas: () => this.canvas,
      from: (e) => {
        if (this.editing || isField(e) || (e.target as HTMLElement).closest("button, a, .folder-zones-twist")) return false;
        const c = this.cellOf(e);
        const el = c && this.find(c.key);
        return !c || !el || (!this.marked.has(c.key) && !onHandle(el, e));
      },
      selected: () => [...this.marked],
      touched: (b) => {
        const rtl = this.el.doc.body.hasClass("mod-rtl");
        const w = this.canvas.clientWidth;
        const box = rtl ? { ...b, l: w - b.r, r: w - b.l } : b;
        return this.lines.flatMap((n) => (n.y < box.b && n.y + n.h > box.t ? n.cells.filter((c, i) => {
        if (n.kind === "row") return !c.row.zone;
        const x = 8 + i * (TILE.w + TILE.gap);
        return n.kind === "tiles" && x < box.r && x + TILE.w > box.l && n.y + TILE.h > box.t;
        }) : []).map((c) => c.key));
      },
      show: (keys) => {
        this.marked.clear();
        keys.forEach((k) => this.marked.add(k));
        this.repaint();
      },
      done: (keys) => {
        this.anchor = keys[0] ?? null;
        this.mark(keys, keys[keys.length - 1] ?? null);
        if (!this.canvas.contains(this.el.doc.activeElement)) this.el.focus({ preventScroll: true });
      },
    });
  }
}
export { Keymap };

/** 一覧ではない落とし先（ホームのパネル、ゴミ箱のボタン） */
export function dropOn(ctl: Ctl, el: HTMLElement, target: Target, hint: HTMLElement | null, loc: Loc | null = null): void {
  const clear = (): void => {
    el.removeClass("is-drop");
    hint?.removeClass("is-shown", "is-refused");
  };
  el.addEventListener("dragover", (e) => {
    if (!ctl.drag) return;
    const v = ctl.judgeDrag(target, target.to === "trash" ? "move" : dragMode(e), loc);
    el.toggleClass("is-drop", v.ok);
    hint?.setText(v.text);
    hint?.toggleClass("is-shown", !!v.text);
    hint?.toggleClass("is-refused", !v.ok);
    if (e.dataTransfer) e.dataTransfer.dropEffect = v.ok ? (target.to === "trash" ? "move" : dragMode(e)) : "none";
    if (v.ok) e.preventDefault();
  });
  el.addEventListener("dragleave", (e) => {
    if (!el.contains(e.relatedTarget as Node | null)) clear();
  });
  el.addEventListener("drop", (e) => {
    const d = ctl.drag;
    clear();
    el.doc.body.removeClass("folder-zones-dragging");
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    const mode = target.to === "trash" ? "move" : dragMode(e);
    const ok = ctl.judgeDrag(target, mode, loc).ok;
    ctl.endDrag();
    if (ok) void ctl.perform(d.rows, d.loc, target, mode, loc);
  });
}
