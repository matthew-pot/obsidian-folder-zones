import { normalizePath, type App, type DataAdapter } from "obsidian";
import type { LocalStore, StoreIO } from "../core/io";
import { basename, dirname } from "../core/paths";
import { uuid7 } from "../core/util";
import type { BlobStore } from "../search/searcher";

/** 同期ストアは Vault の索引に載らない読み書き（追記、圧縮した内容）をするので、アダプタを使う */
export class AdapterIO implements StoreIO {
  private readonly fs: DataAdapter;
  private readonly made = new Set<string>();
  constructor(app: App) {
    this.fs = app.vault.adapter; // rules-allow: adapter
  }
  private async folder(dir: string): Promise<void> {
    if (!dir || this.made.has(dir)) return;
    await this.folder(dirname(dir));
    if (!(await this.fs.exists(dir))) {
      try {
        await this.fs.mkdir(dir);
      } catch (e) {
        if (!(await this.fs.exists(dir))) throw e;
      }
    }
    this.made.add(dir);
  }
  async read(path: string): Promise<Uint8Array | null> {
    return (await this.fs.exists(path)) ? new Uint8Array(await this.fs.readBinary(path)) : null;
  }
  async write(path: string, data: Uint8Array): Promise<void> {
    await this.folder(dirname(normalizePath(path)));
    await this.fs.writeBinary(path, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
  }
  async append(path: string, text: string): Promise<void> {
    await this.folder(dirname(normalizePath(path)));
    await this.fs.append(path, text);
  }
  async remove(path: string): Promise<void> {
    if (await this.fs.exists(path)) await this.fs.remove(path);
  }
  async list(dir: string): Promise<{ files: string[]; folders: string[] }> {
    if (!(await this.fs.exists(dir))) return { files: [], folders: [] };
    const l = await this.fs.list(dir);
    return { files: l.files.map(basename), folders: l.folders.map(basename) };
  }
  async stat(path: string): Promise<{ size: number; mtime: number } | null> {
    const s = await this.fs.stat(path);
    return s ? { size: s.size, mtime: s.mtime } : null;
  }
}
/** この端末のこの Vault だけの小さな値 */
export class VaultLocal implements LocalStore {
  constructor(private readonly app: App) {}
  get<T>(key: string): T | null {
    return (this.app.loadLocalStorage(`folder-zones-${key}`) as T | null) ?? null;
  }
  set(key: string, value: unknown): void {
    this.app.saveLocalStorage(`folder-zones-${key}`, value);
  }
}

const request = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error ?? new Error("IndexedDB"));
  });
/** 作り直せる派生値。IndexedDB に置き、同期しない */
export class LocalDb implements BlobStore {
  private db: IDBDatabase | null = null;
  private values = new Map<string, unknown>();
  private readonly dirty = new Set<string>();
  private timer: number | null = null;
  constructor(private readonly win: Window) {}
  async open(local: LocalStore): Promise<void> {
    let name = local.get<string>("vault");
    if (!name) local.set("vault", (name = uuid7(Date.now())));
    const r = this.win.indexedDB.open(`folder-zones-${name}`, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("values");
      r.result.createObjectStore("blobs");
    };
    this.db = await request(r);
    const s = this.db.transaction("values").objectStore("values");
    const [keys, all] = await Promise.all([request(s.getAllKeys()), request(s.getAll())]);
    this.values = new Map(keys.map((k, i) => [k as string, all[i] as unknown]));
  }
  /** 小さな値の口。読むのは手元の写しから、書くのは少しまとめてから */
  get small(): LocalStore {
    return {
      get: <T>(k: string) => (this.values.get(k) as T | undefined) ?? null,
      set: (k, v) => {
        this.values.set(k, v);
        this.dirty.add(k);
        this.timer ??= this.win.setTimeout(() => void this.flush(), 400);
      },
    };
  }
  async flush(): Promise<void> {
    if (this.timer !== null) this.win.clearTimeout(this.timer);
    this.timer = null;
    if (!this.db || !this.dirty.size) return;
    const s = this.db.transaction("values", "readwrite").objectStore("values");
    for (const k of this.dirty) s.put(this.values.get(k), k);
    this.dirty.clear();
    await new Promise<void>((ok) => {
      s.transaction.oncomplete = () => ok();
      s.transaction.onabort = () => ok();
    });
  }
  async get(key: string): Promise<Uint8Array | null> {
    if (!this.db) return null;
    return ((await request(this.db.transaction("blobs").objectStore("blobs").get(key))) as Uint8Array | undefined) ?? null;
  }
  async set(key: string, v: Uint8Array): Promise<void> {
    if (this.db) await request(this.db.transaction("blobs", "readwrite").objectStore("blobs").put(v, key));
  }
  close(): void {
    this.db?.close();
    this.db = null;
  }
}
