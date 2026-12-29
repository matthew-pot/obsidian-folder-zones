import { getLinkpath, parseYaml, stringifyYaml, TFile, TFolder, type App, type CachedMetadata, type TAbstractFile } from "obsidian";
import { splitNote, type Fm } from "../core/note";
import { dirname, extname, isInside } from "../core/paths";
import type { FileEntry, Host, LinkRef } from "../service/host";

const plain = (fm: Record<string, unknown> | undefined): Fm => {
  const out: Fm = { ...(fm ?? {}) };
  delete out.position;
  return out;
};
const buffer = (d: Uint8Array): ArrayBuffer => d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer;

/** Vault への窓口。索引の更新は遅れて届くので、自分が書いた frontmatter は索引に追いつくまで手元の写しを使う */
export class ObsidianHost implements Host {
  readonly configDir: string;
  private readonly mine = new Map<string, { fm: Fm; mtime: number }>();
  private cached: FileEntry[] | null = null;
  constructor(private readonly app: App) {
    this.configDir = this.app.vault.configDir;
  }
  now(): number {
    return Date.now();
  }
  /** 一覧はイベントが届くまで使い回す */
  invalidate(): void {
    this.cached = null;
  }
  indexChanged(file: TFile, cache: CachedMetadata): void {
    const m = this.mine.get(file.path);
    if (!m) return;
    // 自分より前の書き込みの索引が後から届くことがある。自分の後に誰かが書いていれば、手元の写しはもう古い
    if (JSON.stringify(plain(cache.frontmatter)) === JSON.stringify(m.fm) || file.stat.mtime !== m.mtime) this.mine.delete(file.path);
  }
  private remember(path: string, fm: Fm): void {
    this.mine.set(path, { fm, mtime: this.file(path).stat.mtime });
  }
  renamed(from: string, to: string): void {
    this.invalidate();
    for (const [p, m] of [...this.mine]) {
      if (!isInside(p, from)) continue;
      this.mine.delete(p);
      this.mine.set(to + p.slice(from.length), m);
    }
  }
  deleted(path: string): void {
    this.invalidate();
    for (const p of [...this.mine.keys()]) if (isInside(p, path)) this.mine.delete(p);
  }
  private make(f: TAbstractFile): FileEntry {
    return f instanceof TFile ? { path: f.path, folder: false, ctime: f.stat.ctime, mtime: f.stat.mtime, size: f.stat.size } : { path: f.path, folder: true, ctime: 0, mtime: 0, size: 0 };
  }
  list(): FileEntry[] {
    return (this.cached ??= this.app.vault.getAllLoadedFiles().filter((f) => f.path !== "/" && f.path !== "").map((f) => this.make(f)));
  }
  entry(path: string): FileEntry | null {
    const f = path ? this.app.vault.getAbstractFileByPath(path) : null;
    return f ? this.make(f) : null;
  }
  private file(path: string): TFile {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) throw new Error(`ENOENT ${path}`);
    return f;
  }
  private cache(path: string): CachedMetadata | null {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? this.app.metadataCache.getFileCache(f) : null;
  }
  fm(path: string): Fm | null {
    const m = this.mine.get(path);
    if (m) return m.fm;
    const c = this.cache(path);
    return c?.frontmatter ? plain(c.frontmatter) : null;
  }
  indexed(path: string): boolean {
    return this.mine.has(path) || this.cache(path) !== null || this.entry(path)?.size === 0;
  }
  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.app.vault.readBinary(this.file(path)));
  }
  async write(path: string, data: Uint8Array): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) await this.app.vault.modifyBinary(f, buffer(data));
    else {
      await this.mkdir(dirname(path));
      await this.app.vault.createBinary(path, buffer(data));
    }
    if (extname(path) === "md") {
      const y = splitNote(data).yaml;
      this.remember(path, y === null ? {} : (this.parseYaml(y) ?? {}));
    }
    this.invalidate();
  }
  async mkdir(path: string): Promise<void> {
    if (!path || this.app.vault.getAbstractFileByPath(path)) return;
    await this.mkdir(dirname(path));
    await this.app.vault.createFolder(path);
    this.invalidate();
  }
  async editFm(path: string, fn: (fm: Fm) => void): Promise<void> {
    if (extname(path) !== "md") throw new Error(`not a note: ${path}`);
    let after: Fm = {};
    await this.app.fileManager.processFrontMatter(this.file(path), (fm: Fm) => {
      fn(fm);
      after = structuredClone(plain(fm));
    });
    this.remember(path, after);
    this.invalidate();
  }
  async rename(from: string, to: string): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(from);
    if (!f) throw new Error(`ENOENT ${from}`);
    await this.mkdir(dirname(to));
    await this.app.fileManager.renameFile(f, to);
    this.invalidate();
  }
  async trash(path: string): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f) await this.app.fileManager.trashFile(f);
    this.invalidate();
  }
  links(path: string): LinkRef[] {
    const c = this.cache(path);
    const as = (embed: boolean) => (l: { link: string }): LinkRef => ({ path: this.resolve(l.link, path), embed, text: l.link });
    return [...(c?.links ?? []).map(as(false)), ...(c?.embeds ?? []).map(as(true))];
  }
  resolve(link: string, source: string): string | null {
    const p = getLinkpath(link);
    return p ? (this.app.metadataCache.getFirstLinkpathDest(p, source)?.path ?? null) : null;
  }
  linkText(target: string, source: string): string {
    const f = this.app.vault.getAbstractFileByPath(target);
    return f instanceof TFile ? this.app.metadataCache.fileToLinktext(f, source, true) : target.replace(/\.md$/, "");
  }
  parseYaml(text: string): Fm | null {
    try {
      const v: unknown = parseYaml(text);
      if (v === null || v === undefined) return {};
      return typeof v === "object" && !Array.isArray(v) ? (v as Fm) : null;
    } catch {
      return null;
    }
  }
  stringifyYaml(fm: Fm): string {
    return stringifyYaml(fm);
  }
  bodyTags(path: string): string[] {
    return (this.cache(path)?.tags ?? []).map((t) => t.tag.replace(/^#/, ""));
  }
  folder(path: string): TFolder | null {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFolder ? f : null;
  }
}
