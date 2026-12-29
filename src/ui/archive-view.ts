import { ItemView, MarkdownRenderer, setIcon, TFile, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import type { Manifest } from "../core/cas";
import { idTime } from "../core/hlc";
import { isNote } from "../core/files";
import { splitNote } from "../core/note";
import { extname, stem } from "../core/paths";
import { fromUtf8, isHash, isUuid } from "../core/util";
import { day, t } from "../i18n";
import type { Zones } from "../service/zones";
import { refreshTitle } from "./cells";
import { ARCHIVE, type Ctl } from "./ctl";
import { DiffModal } from "./dialogs";

const IMAGE: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml", webp: "image/webp", avif: "image/avif", bmp: "image/bmp" };
/** 凍結の操作が一緒に保存した、ノートと添付の版 */
export interface Era { at: number; notes: Map<string, string>; files: Map<string, { len: number; chunks: string[] }> }
export async function eraOf(z: Zones, rev: string): Promise<Era | null> {
  const all = z.model.snapshots();
  // 参照先として保存された版は、その凍結の一員として扱う
  const own = all.find((s) => s.hash === rev) ?? all.find((s) => z.model.pins(s.op).some((p) => p.hash === rev));
  if (!own) return null;
  const op = own.op.split("/")[0] ?? "";
  const same = all.filter((s) => s.op.split("/")[0] === op);
  const notes = new Map<string, string>([...z.model.pins(op).map((p): [string, string] => [p.target, p.hash]), ...same.map((s): [string, string] => [s.obj, s.hash])]);
  const files = new Map<string, { len: number; chunks: string[] }>();
  for (const s of same) for (const x of (await z.manifest(s.hash))?.ext ?? []) files.set(x.path, x);
  return { at: idTime(op), notes, files };
}

/** 当時の版を CAS から取り出して、読み取り専用で見せる（§7.4） */
export class ArchiveView extends ItemView {
  navigation = true;
  private id = "";
  private rev = "";
  private title = "";
  private drawing = 0;
  /** 帯の文。日付の形式を変えたら書き直す */
  private banner: () => void = () => undefined;
  private blobs: string[] = [];
  private off: () => void = () => undefined;
  constructor(leaf: WorkspaceLeaf, private readonly ctl: Ctl, private readonly host: { ready: boolean; onUpdate(fn: () => void): () => void }) {
    super(leaf);
  }
  getViewType(): string {
    return ARCHIVE;
  }
  getDisplayText(): string {
    return this.title || t("open");
  }
  getIcon(): string {
    return "file-lock";
  }
  getState(): Record<string, unknown> {
    return { id: this.id, rev: this.rev };
  }
  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const s = state as { id?: unknown; rev?: unknown } | null;
    if (isUuid(s?.id) && isHash(s?.rev) && (s.id !== this.id || s.rev !== this.rev)) {
      this.id = s.id;
      this.rev = s.rev;
      result.history = true;
      this.title = "";
      await this.render();
    }
    await super.setState(state, result);
  }
  async onOpen(): Promise<void> {
    this.contentEl.addClass("folder-zones-archive");
    // 起動の直後は内容がまだ読めない。読めたら一度だけ描く
    this.off = this.host.onUpdate(() => {
      if (!this.title && this.id) void this.render();
      else this.banner();
    });
    await this.render();
  }
  async onClose(): Promise<void> {
    this.off();
    this.release();
  }
  private release(): void {
    this.blobs.forEach((b) => URL.revokeObjectURL(b));
    this.blobs = [];
  }
  private async render(): Promise<void> {
    if (!this.host.ready || !this.id) return;
    const turn = ++this.drawing;
    const { ctl, contentEl: el } = this;
    const { z } = ctl;
    const o = z.model.get(this.id);
    const era = await eraOf(z, this.rev);
    const m = await z.manifest(this.rev);
    const body = m && (await z.cas.getContent(m.body));
    if (turn !== this.drawing) return;
    this.release();
    this.banner = () => undefined;
    el.empty();
    const erased = z.model.snapshots(this.id).some((s) => s.hash === this.rev && s.erased);
    if (!m || !body || m.obj !== this.id) return void el.createDiv({ cls: "folder-zones-empty", text: t(erased ? "archive.erased" : "archive.missing") });
    this.title = o?.title || stem(m.path);
    refreshTitle(this);
    const bar = el.createDiv({ cls: "folder-zones-bar" });
    setIcon(bar.createSpan(), "lock");
    const note = bar.createSpan({ cls: "folder-zones-bar-text" });
    this.banner = () => note.setText(t("archive.banner", { at: era ? day(era.at) : "" }));
    this.banner();
    const add = (text: string, run: () => unknown): void => bar.createEl("button", { text }).addEventListener("click", () => void run());
    const file = !isNote(m.path);
    if (!file) add(t("diff"), () => showDiff(ctl, this.id, this.rev));
    if (o?.state === "ARCHIVE" && o.archived_from !== "MEMBER") add(t("fork"), () => ctl.fork(o));
    add(t("copyLink"), () => navigator.clipboard.writeText(uriFor(this.id, this.rev)).then(() => ctl.toast(t("copyLink"))));
    if (file) {
      add(t("archive.extract"), () => this.extract(m, body));
      const box = el.createDiv({ cls: "folder-zones-doc" });
      box.createEl("h1", { text: this.title, cls: "inline-title" });
      if (!this.image(box, m.path, body, this.title)) box.createEl("p", { text: t("archive.file") });
      return;
    }
    const doc = el.createDiv({ cls: "folder-zones-doc markdown-preview-view markdown-rendered" });
    doc.createEl("h1", { text: this.title, cls: "inline-title" });
    await this.draw(doc, m, fromUtf8(body), era, 0);
    doc.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("a.internal-link");
      if (!a) return;
      e.preventDefault();
      e.stopPropagation();
      const from = a.closest<HTMLElement>("[data-folder-zones-from]")?.dataset.folderZonesFrom ?? m.path;
      void this.follow(a.dataset.href ?? "", from, era);
    }, { capture: true });
  }
  private image(el: HTMLElement, path: string, data: Uint8Array, alt: string): boolean {
    const type = IMAGE[extname(path)];
    if (!type) return false;
    const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
    this.blobs.push(url);
    el.createEl("img", { attr: { src: url, alt } });
    return true;
  }
  /** 当時のファイルを、今のファイルとは別に取り出して開く */
  private async extract(m: Manifest, data: Uint8Array): Promise<void> {
    const { ctl } = this;
    const { z } = ctl;
    await ctl.guard(async () => {
      const to = z.freshFor(z.looseDir(), m.path, false);
      await z.host.write(to, data);
      z.scan();
      z.emit();
      await ctl.openPath(to, true);
    });
  }
  private async draw(el: HTMLElement, m: Manifest, text: string, era: Era | null, depth: number): Promise<void> {
    el.dataset.folderZonesFrom = m.path;
    // 埋め込みを標準の描画に任せると現在の版が出るので、目印に置き換えて後から当時の版を入れる
    const embeds: string[] = [];
    let fence = false;
    const marked = text.split("\n").map((l) => {
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      return fence ? l : l.replace(/!\[\[([^\]]+)\]\]/g, (_, x: string) => `<span class="folder-zones-embed" data-n="${embeds.push(x) - 1}"></span>`);
    }).join("\n");
    await MarkdownRenderer.render(this.app, marked, el, m.path, this);
    for (const box of el.querySelectorAll<HTMLElement>(".task-list-item-checkbox")) (box as HTMLInputElement).disabled = true;
    for (const s of el.querySelectorAll<HTMLElement>("span.folder-zones-embed")) {
      const link = embeds[Number(s.dataset.n)];
      if (link !== undefined && !s.childElementCount) await this.embed(s, link, m, era, depth);
    }
  }
  private async embed(el: HTMLElement, raw: string, m: Manifest, era: Era | null, depth: number): Promise<void> {
    const { z } = this.ctl;
    const link = raw.split("|")[0]?.split("#")[0] ?? "";
    const hit = await this.locate(link, m.path, era);
    if (hit?.kind === "file") {
      const data = await z.cas.getContent(hit.content);
      if (data && this.image(el, hit.path, data, link)) return;
    } else if (hit?.kind === "note" && depth < 3) {
      const x = await z.manifest(hit.hash);
      const body = x && (await z.cas.getContent(x.body));
      if (x && body && !isNote(x.path)) {
        if (this.image(el, x.path, body, link)) return;
      } else if (x && body) {
        el.addClass("markdown-embed");
        await this.draw(el.createDiv({ cls: "markdown-embed-content" }), x, fromUtf8(body), era, depth + 1);
        return;
      }
    }
    el.createEl("a", { cls: "internal-link", text: raw, attr: { "data-href": raw, href: raw } });
  }
  /** リンクの先を、当時の版の中から探す */
  private async locate(link: string, from: string, era: Era | null): Promise<{ kind: "note"; id: string; hash: string } | { kind: "file"; path: string; content: { len: number; chunks: string[] } } | null> {
    const { z } = this.ctl;
    if (!era || !link) return null;
    const now = z.host.resolve(link, from);
    const o = now ? z.objAt(now) : null;
    const h = o && era.notes.get(o.id);
    if (o && h) return { kind: "note", id: o.id, hash: h };
    if (now) {
      const f = era.files.get(now);
      if (f) return { kind: "file", path: now, content: f };
    }
    // 凍結の後に名前や場所が変わったもの
    const ends = (p: string): boolean => p === link || p === `${link}.md` || p.endsWith(`/${link}`) || p.endsWith(`/${link}.md`);
    for (const [path, content] of era.files) if (ends(path)) return { kind: "file", path, content };
    for (const [id, hash] of era.notes) if (ends((await z.manifest(hash))?.path ?? "")) return { kind: "note", id, hash };
    return null;
  }
  private async follow(href: string, from: string, era: Era | null): Promise<void> {
    const hit = await this.locate(href.split("|")[0]?.split("#")[0] ?? "", from, era);
    if (hit?.kind === "note") return this.ctl.openArchive(hit.id, hit.hash, this.leaf);
    await this.app.workspace.openLinkText(href, from, true);
  }
}
export const uriFor = (id: string, rev?: string): string => `obsidian://folder-zones?id=${id}${rev ? `&rev=${rev.slice(3)}` : ""}`;
export async function showDiff(ctl: Ctl, id: string, rev: string): Promise<void> {
  const { z } = ctl;
  const m = await z.manifest(rev);
  const old = m && (await z.cas.getContent(m.body));
  const path = z.path(id);
  const f = path ? ctl.app.vault.getAbstractFileByPath(path) : null;
  if (!old || !(f instanceof TFile) || !path) return ctl.toast(t("archive.missing"));
  const o = z.model.get(id);
  // 本文がアーカイブだけにあるなら、現在の版は凍結時の版そのもの
  const cur = o?.stub && o.frozen_hash ? await z.manifest(o.frozen_hash).then((x) => (x ? z.cas.getContent(x.body) : null)) : splitNote(await z.host.read(path)).body;
  if (cur) new DiffModal(ctl.app, t("diff"), fromUtf8(old), fromUtf8(cur)).open();
}
