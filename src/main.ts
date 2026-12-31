import { Platform, MarkdownView, Plugin, TFile, TFolder, View, debounce, type Menu, type TAbstractFile, type WorkspaceLeaf } from "obsidian";
import type { Extension } from "@codemirror/state";
import { loadZstd } from "./core/zstd";
import { extname, isInside, STORE } from "./core/paths";
import { colorProps } from "./core/colors";
import { ZONES } from "./core/types";
import { isHash, isUuid, Mutex } from "./core/util";
import { ZONE_NAME, paired, setDateFormat, t, type Key } from "./i18n";
import { AdapterIO, LocalDb, VaultLocal } from "./obsidian/stores";
import { ObsidianHost } from "./obsidian/host";
import { EditMeter } from "./service/activity";
import { collectGarbage, dehydrate, runPurges, scrub } from "./service/archive";
import { reconcile } from "./service/reconcile";
import { autoPurge } from "./service/review";
import { DEFAULTS, followPaths, moved, readSettings, type Settings } from "./service/settings";
import { Zones } from "./service/zones";
import { Searcher } from "./search/searcher";
import { ArchiveView } from "./ui/archive-view";
import { ARCHIVE, Ctl, HOME, PANEL, TREE, WINDOW, type Shell } from "./ui/ctl";
import { exportDialog, mergeDialog, stripDialog } from "./ui/dialogs";
import { editorExtensions, frozenBanners, frozenExtensions, guardTasks, isFrozen } from "./ui/editor";
import { HomeView } from "./ui/home";
import { PanelView } from "./ui/panel";
import { row } from "./ui/places";
import { canDue } from "./service/subfolders";
import { editDue } from "./ui/due";
import { RemindModal, ofFolder, ofProject, remind } from "./ui/remind";
import { SettingsTab } from "./ui/settings-tab";
import { SetupModal } from "./ui/setup";
import { TreeView } from "./ui/tree";
import { WindowView } from "./ui/window";

const README = `This folder holds the records of the Folder Zones plugin: a log of operations and the archived versions of notes.
Please do not edit or delete it. Deleting it loses the zones, relations and archives of this vault (your notes stay as they are).

このフォルダは Folder Zones プラグインの記録です。操作の履歴と、凍結した版の内容が入っています。
編集も削除もしないでください。消すと、分類・関係・アーカイブが失われます（ノートそのものは残ります）。
`;
const TICK = 30_000;
const HOUR = 3_600_000;

export default class FolderZonesPlugin extends Plugin {
  settings: Settings = structuredClone(DEFAULTS);
  /** 画面が中身を読めるようになったか */
  ready = false;
  ctl!: Ctl;
  z!: Zones;
  private host!: ObsidianHost;
  private db!: LocalDb;
  private search!: Searcher;
  private meter!: EditMeter;
  private readonly watchers = new Set<() => void>();
  private readonly work = new Mutex();
  private scanTimer: number | null = null;
  private settleTimer: number | null = null;
  private frame: number | null = null;
  private fillTimer: number | null = null;
  private closed = false;
  private failed = "";
  private readonly editors: Extension[] = [];
  /** 開いているノートのうち、凍結しているもの */
  private frozen = "";
  private readonly renames: [string, string][] = [];

  async onload(): Promise<void> {
    // 途中で有効にしたり読み込み直したりしたときは、起動とみなさない
    const launching = !this.app.workspace.layoutReady;
    await this.loadSettings();
    this.host = new ObsidianHost(this.app);
    this.db = new LocalDb(window);
    const local = new VaultLocal(this.app);
    this.z = new Zones({ host: this.host, io: new AdapterIO(this.app), local, bulk: this.db.small, settings: this.settings, readme: README });
    this.search = new Searcher(this.z, this.db);
    const shell: Shell = {
      app: this.app, z: this.z, search: this.search,
      saveSettings: () => this.saveSettings(),
      openSettings: () => {
        const s = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
        s?.open();
        s?.openTabById(this.manifest.id);
      },
      openSetup: (closed) => this.whenReady(() => new SetupModal(this.ctl, closed).open()),
    };
    this.ctl = new Ctl(shell);
    this.z.notify = (n) => this.ctl.notice(n);
    this.z.saveSoon = () => this.keepOrders();
    const views: [string, (l: WorkspaceLeaf) => HomeView | WindowView | PanelView | TreeView | ArchiveView][] = [
      [HOME, (l) => new HomeView(l, this.ctl, this)], [WINDOW, (l) => new WindowView(l, this.ctl, this)], [PANEL, (l) => new PanelView(l, this.ctl, this)],
      [TREE, (l) => new TreeView(l, this.ctl, this)], [ARCHIVE, (l) => new ArchiveView(l, this.ctl, this)],
    ];
    for (const [type, make] of views) this.registerView(type, make);
    this.addRibbonIcon("layout-grid", `Folder Zones: ${t("home")}`, () => void this.ctl.openHome());
    this.addSettingTab(new SettingsTab(this.app, this, this.settings, () => (this.ready ? this.ctl : null), () => this.saveSettings()));
    this.editors.push(...editorExtensions(this.ctl, this.ctl.contexts));
    this.registerEditorExtension(this.editors);
    this.commands();
    this.menus();
    this.registerObsidianProtocolHandler("folder-zones", (p) => this.whenReady(() => this.openLink(p.id, p.rev)));
    this.app.workspace.onLayoutReady(() => {
      // 記録を読み終えるのを待たずに開く。中身は読めしだい出る
      if (launching) void this.greet();
      this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.fillSoon()));
      this.registerEvent(this.app.workspace.on("layout-change", () => this.fillSoon()));
      // つかんだ行が描き直しで消えると dragend が届かない。ドラッグ中は出ない動きが来たら、終わったとみなす
      this.registerDomEvent(this.app.workspace.containerEl, "pointermove", () => this.ctl.dragging && this.ctl.endDrag());
      void this.start();
    });
  }
  onunload(): void {
    this.closed = true;
    this.ready = false;
    for (const id of [this.scanTimer, this.settleTimer, this.fillTimer]) if (id !== null) window.clearTimeout(id);
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    for (const l of this.app.workspace.getLeavesOfType("markdown")) l.view.containerEl.querySelector(":scope > .folder-zones-bar")?.remove();
    void (async () => {
      await this.search.save();
      this.search.close();
      await this.db.flush();
      this.db.close();
    })();
  }

  // ---- 設定 ----
  private async loadSettings(): Promise<void> {
    // 画面や設定タブが同じ入れ物を見ているので、入れ替えずに中身を写す
    Object.assign(this.settings, readSettings(await this.loadData()));
    setDateFormat(this.settings.dateFormat);
  }
  async saveSettings(): Promise<void> {
    setDateFormat(this.settings.dateFormat);
    await this.saveData(this.settings);
    this.settingsChanged();
  }
  /** フォルダの名前を変えると続けて起きるので、まとめて書く */
  private readonly keepOrders = debounce(() => void this.saveData(this.settings), 500, true);
  async onExternalSettingsChange(): Promise<void> {
    await this.loadSettings();
    this.settingsChanged();
  }
  private settingsChanged(): void {
    if (!this.ready) return;
    this.fillSoon();
    this.z.scan();
    this.z.emit();
    this.settleSoon();
  }

  // ---- 初期画面 ----
  private async greet(): Promise<void> {
    if (this.settings.treeFirst) await this.ctl.guard(() => this.ctl.frontTree());
    if (this.settings.homeAs !== "none") await this.ctl.openHome();
  }
  /** 空の新しいタブをホームにする。タブを作ってすぐ何かを開く操作とぶつからないよう、少し待っても空のままのときだけ */
  private fillSoon(): void {
    if (this.settings.homeAs !== "always") return;
    if (this.fillTimer !== null) window.clearTimeout(this.fillTimer);
    this.fillTimer = window.setTimeout(() => {
      this.fillTimer = null;
      const l = this.app.workspace.getMostRecentLeaf();
      if (this.closed || this.settings.homeAs !== "always" || l?.view.getViewType() !== "empty") return;
      void l.setViewState({ type: HOME, active: this.app.workspace.getActiveViewOfType(View)?.leaf === l });
    }, 100);
  }

  // ---- 起動 ----
  onUpdate(fn: () => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }
  private readonly waiting: (() => void)[] = [];
  private whenReady(fn: () => void): void {
    if (this.ready) fn();
    else if (this.failed) this.ctl.toast(this.failed);
    else this.waiting.push(fn);
  }
  private async start(): Promise<void> {
    try {
      const local = new VaultLocal(this.app);
      await Promise.all([loadZstd(), this.db.open(local)]);
      await this.z.open();
      await this.search.open();
    } catch (e) {
      console.error("Folder Zones", e);
      this.failed = t("load.failed", { why: e instanceof Error ? e.message : String(e) });
      this.waiting.length = 0;
      this.ctl.toast(this.failed);
      return;
    }
    if (this.closed) return;
    this.meter = new EditMeter(this.z);
    this.ready = true;
    this.register(this.z.subscribe(() => this.refresh()));
    this.watch();
    this.refresh();
    for (const f of this.waiting.splice(0)) f();
    const open = this.app.workspace.getActiveFile();
    if (open) void this.meter.opened(open.path);
    this.registerInterval(window.setInterval(() => void this.tick(), TICK));
    this.registerInterval(window.setInterval(() => void this.chores(), HOUR));
    this.settleSoon(2000);
    void this.ctl.guard(() => this.ctl.offerTree());
    void this.reminders();
    // 起動の直後は他の処理と重なるので、重い定期処理は少し後にする
    this.registerInterval(window.setTimeout(() => void this.chores(), 60_000));
  }
  /** 他の端末の変更を取り込んでから、最初の確認をする */
  private async reminders(): Promise<void> {
    await this.settle();
    const run = async (starting: boolean): Promise<void> => {
      if (this.closed || this.settings.paused) return;
      await this.ctl.guard(() => remind(this.ctl, starting));
    };
    await run(true);
    if (!this.closed) this.registerInterval(window.setInterval(() => void run(false), TICK));
  }
  /** 画面の描き直し。1フレームに1回へまとめる */
  private refresh(): void {
    this.frame ??= window.requestAnimationFrame(() => {
      this.frame = null;
      if (this.closed) return;
      // 色は「仕分けるものがある」合図。Unsorted が空なら付けない
      const sorted = this.ready && this.ctl.counts().unsorted === 0;
      for (const type of [HOME, WINDOW, PANEL, TREE]) for (const l of this.app.workspace.getLeavesOfType(type)) {
        l.view.containerEl.toggleClass("folder-zones-colored", this.settings.zoneColors);
        l.view.containerEl.setCssProps(colorProps(this.settings.colors));
        l.view.containerEl.toggleClass("folder-zones-all-sorted", sorted);
      }
      for (const f of [...this.watchers]) f();
      frozenBanners(this.ctl);
      this.lockEditors();
    });
  }
  /** 開いたままのノートが凍結されたり戻されたりしたら、編集できるかどうかも切り替える */
  private lockEditors(): void {
    const now = this.app.workspace.getLeavesOfType("markdown").flatMap((l) => (l.view instanceof MarkdownView && isFrozen(this.ctl, l.view.file?.path) ? [l.view.file?.path] : [])).join("\0");
    if (now === this.frozen) return;
    this.frozen = now;
    this.editors.splice(1, this.editors.length, ...frozenExtensions(this.ctl));
    this.app.workspace.updateOptions();
  }

  // ---- 見張る ----
  private watch(): void {
    const { vault, metadataCache, workspace } = this.app;
    const store = (p: string): boolean => isInside(p, STORE) || p === STORE;
    const changed = (f: TAbstractFile): void => {
      this.host.invalidate();
      if (store(f.path)) return this.settleSoon();
      this.scanSoon();
    };
    this.registerEvent(vault.on("create", changed));
    this.registerEvent(vault.on("modify", (f) => {
      changed(f);
      if (f instanceof TFile && !store(f.path)) void this.meter.modified(f.path).catch(() => undefined);
    }));
    this.registerEvent(vault.on("delete", (f) => {
      this.host.deleted(f.path);
      changed(f);
    }));
    this.registerEvent(vault.on("rename", (f, old) => {
      this.host.renamed(old, f.path);
      this.meter.renamed(old, f.path);
      this.z.renamed(old, f.path);
      if (followPaths(this.settings, old, f.path)) this.keepOrders();
      const at = moved(old, f.path);
      if (f instanceof TFolder) {
        for (const l of [...this.app.workspace.getLeavesOfType(WINDOW), ...this.app.workspace.getLeavesOfType(TREE), ...this.app.workspace.getLeavesOfType(HOME)]) if (l.view instanceof WindowView || l.view instanceof TreeView || l.view instanceof HomeView) l.view.renamed(at);
        this.renames.push([old, f.path]);
      }
      changed(f);
    }));
    this.registerEvent(metadataCache.on("changed", (f, _data, cache) => {
      this.host.indexChanged(f, cache);
      this.z.recheck.add(f.path);
      this.scanSoon();
    }));
    this.registerEvent(metadataCache.on("resolved", () => this.scanSoon()));
    this.registerEvent(workspace.on("file-open", (f) => {
      if (f) void this.meter.opened(f.path);
      frozenBanners(this.ctl);
    }));
    this.registerEvent(workspace.on("layout-change", () => this.refresh()));
    const guard = (doc: Document): void => {
      this.registerDomEvent(doc, "click", (e) => guardTasks(this.ctl, e), { capture: true });
      for (const n of ["copy", "cut"] as const) this.registerDomEvent(doc, n, () => this.ctl.forgetClip());
    };
    // 起動したときに復元された、切り離したウィンドウも含める
    for (const d of this.ctl.docs()) guard(d);
    this.registerEvent(workspace.on("window-open", (w) => guard(w.doc)));
    // 閉じる前に、溜めた値を残す
    this.registerEvent(workspace.on("quit", (tasks) => tasks.add(async () => {
      await this.search.save();
      await this.db.flush();
    })));
  }
  private scanSoon(): void {
    this.scanTimer ??= window.setTimeout(() => {
      this.scanTimer = null;
      if (this.closed) return;
      this.z.scan();
      this.z.emit();
      this.settleSoon();
    }, 250);
  }
  /** 変更が落ち着いてから、記録とファイルを照らし合わせる */
  private settleSoon(wait = 1500): void {
    if (this.settleTimer !== null) window.clearTimeout(this.settleTimer);
    this.settleTimer = window.setTimeout(() => {
      this.settleTimer = null;
      void this.settle();
    }, wait);
  }
  private settle(): Promise<void> {
    return this.work.run(async () => {
      if (this.closed || this.settings.paused) return;
      try {
        await this.z.engine.poll();
        for (const [from, to] of this.renames.splice(0)) await this.z.followTitle(from, to);
        await reconcile(this.z);
        await this.search.sync();
      } catch (e) {
        console.error("Folder Zones", e);
      }
    });
  }
  private async tick(): Promise<void> {
    await this.settle();
    await this.work.run(async () => {
      if (this.closed || this.settings.paused) return;
      try {
        await this.meter.flush();
        await this.z.engine.ackIfDue();
        await runPurges(this.z);
        await this.search.save();
      } catch (e) {
        console.error("Folder Zones", e);
      }
    });
  }
  /** 1時間ごとで足りる処理。片付けは1日1回 */
  private async chores(): Promise<void> {
    await this.work.run(async () => {
      if (this.closed || this.settings.paused || this.z.engine.blocked) return;
      const { z } = this;
      try {
        await autoPurge(z);
        if (z.host.now() - (z.env.bulk.get<number>("choresAt") ?? 0) < 24 * HOUR) return;
        z.env.bulk.set("choresAt", z.host.now());
        await z.engine.checkpoint();
        await z.engine.truncate();
        await scrub(z, (Platform.isMobile ? 10 : 50) * 1024 * 1024);
        if (this.settings.dehydrate) for (const o of z.model.live()) if (o.state === "ARCHIVE" && !o.stub) await dehydrate(z, o);
        await collectGarbage(z);
      } catch (e) {
        console.error("Folder Zones", e);
      }
    });
  }

  // ---- 入口 ----
  private openLink(id: string | undefined, rev: string | undefined): void {
    if (!isUuid(id)) return this.ctl.toast(t("link.unknown"));
    const o = this.z.model.get(id);
    const hash = rev ? (rev.startsWith("b3:") ? rev : `b3:${rev}`) : (o?.frozen_hash ?? null);
    if (hash && isHash(hash)) return void this.ctl.openArchive(id, hash);
    if (!o) return this.ctl.toast(t("link.unknown"));
    void this.ctl.openItem(this.z.itemOf(o), o.kind !== "FOLDER");
  }
  private commands(): void {
    const add = (id: string, key: Key, run: () => unknown): void => void this.addCommand({ id, name: t(key), callback: () => this.whenReady(() => void run()) });
    const { ctl } = this;
    add("open-home", "cmd.home", () => ctl.openHome());
    add("open-tree", "cmd.tree", () => ctl.openTree());
    add("open-panel", "cmd.panel", () => ctl.showPanel(true));
    add("search", "cmd.search", async () => {
      await ctl.showPanel(true);
      const v = this.app.workspace.getLeavesOfType(PANEL)[0]?.view;
      if (v instanceof PanelView) v.focusInput();
    });
    add("new-note", "cmd.capture", () => ctl.add({ kind: "zone", zone: "unsorted" }));
    add("new-project", "cmd.newProject", () => ctl.add({ kind: "zone", zone: "projects" }));
    add("new-area", "cmd.newArea", () => ctl.add({ kind: "zone", zone: "areas" }));
    add("new-resource", "cmd.newResource", () => ctl.add({ kind: "zone", zone: "resources" }));
    add("undo", "cmd.undo", () => ctl.undo());
    add("set-up", "cmd.setup", () => ctl.shell.openSetup());
    add("export", "cmd.export", () => exportDialog(ctl));
    add("remove-keys", "cmd.strip", () => stripDialog(ctl));
    const note = (id: string, name: string, run: (path: string) => unknown): void => void this.addCommand({
      id, name,
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || !this.ready || !this.z.itemAt(f.path)) return false;
        if (!checking) void run(f.path);
        return true;
      },
    });
    const rows = (path: string) => [this.z.itemAt(path)].flatMap((i) => (i ? [row(i)] : []));
    note("move-note", t("cmd.move"), (p) => ctl.moveDialog(rows(p), null));
    note("trash-note", t("cmd.trash"), (p) => ctl.trash(rows(p)));
    for (const zone of ZONES) note(`to-${zone}`, t("cmd.zone", { zone: ZONE_NAME[zone] }), (p) => ctl.toZone(rows(p), zone));
    note("merge-back", t("cmd.merge"), (p) => {
      const o = this.z.objAt(p);
      return o ? mergeDialog(ctl, o) : ctl.toast(ctl.why({ code: "NO_FORK_BASE" }));
    });
  }
  private menus(): void {
    const fill = (m: Menu, files: TAbstractFile[]): void => {
      if (!this.ready || this.settings.paused) return;
      const rows = files.flatMap((f) => {
        const i = this.z.itemAt(f.path);
        return i && (i.md || i.folder || extname(f.path)) ? [row(i)] : [];
      });
      if (!rows.length) return;
      m.addItem((x) => x.setSection("folder-zones").setTitle(paired("Folder Zones", t("move"))).setIcon("folder-input").onClick(() => void this.ctl.moveDialog(rows, null)));
      if (rows.every(({ item: i }) => i && i.state !== "ARCHIVE" && (i.md || i.folder))) {
        const label = t(rows.every((r) => r.item?.folder) ? "tag.addIn" : "tag.add");
        m.addItem((x) => x.setSection("folder-zones").setTitle(paired("Folder Zones", label)).setIcon("tag").onClick(() => void this.ctl.addTag(rows)));
      }
      const project = rows.length === 1 ? rows[0]?.item?.obj : null;
      if (project?.state === "PROJECT") m.addItem((x) => x.setSection("folder-zones").setTitle(paired("Folder Zones", t("remind"))).setIcon("alarm-clock").onClick(() => new RemindModal(this.ctl, ofProject(project)).open()));
      const sub = rows.length === 1 ? rows[0]?.item : null;
      if (sub && canDue(this.z, sub)) {
        m.addItem((x) => x.setSection("folder-zones").setTitle(paired("Folder Zones", t(sub.due === undefined ? "due.set" : "due.change"))).setIcon("calendar-plus").onClick(() => void editDue(this.ctl, sub)));
        m.addItem((x) => x.setSection("folder-zones").setTitle(paired("Folder Zones", t("remind"))).setIcon("alarm-clock").onClick(() => new RemindModal(this.ctl, ofFolder(this.ctl, sub)).open()));
      }
      m.addItem((x) => x.setSection("folder-zones").setTitle(paired("Folder Zones", t("toTrash"))).setIcon("trash").onClick(() => void this.ctl.trash(rows)));
    };
    this.registerEvent(this.app.workspace.on("file-menu", (m, f) => fill(m, [f])));
    this.registerEvent(this.app.workspace.on("files-menu", (m, fs) => fill(m, fs)));
  }
}
