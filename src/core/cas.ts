import type { StoreIO } from "./io";
import { STORE } from "./paths";
import { canonical, fromUtf8, hash, isHash, utf8 } from "./util";
import { compress, decompress, GENERATION } from "./zstd";

export const CAS_DIR = `${STORE}/cas/b3`;
export const TRASH_DIR = `${STORE}/cas/trash`;
export const MAX_CHUNK = 64 * 1024;
export const MAX_MANIFEST = 16 * 1024 * 1024;
const MIN = 4 * 1024;
const MASK = (1 << 14) - 1; // 平均 16 KiB

export interface Content { len: number; chunks: string[] }
export interface Manifest {
  kind: "folder-zones-manifest";
  v: 1;
  obj: string;
  path: string;
  fm: Record<string, unknown>;
  body: Content;
  ext?: (Content & { path: string })[];
}
export type ChunkState = "ok" | "missing" | "corrupt";

const GEAR = (() => {
  // 固定の種から作る。端末ごとに区切りが変わると、同じ内容に別のチャンクができる
  const t = new Uint32Array(256);
  let x = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    t[i] = x >>> 0;
  }
  return t;
})();
/** 内容定義チャンク化（Gear ハッシュ）。小さな内容は分けない */
export function split(data: Uint8Array, always = false): Uint8Array[] {
  if (data.length <= MAX_CHUNK && !always) return data.length ? [data] : [];
  const out: Uint8Array[] = [];
  let start = 0;
  while (start < data.length) {
    let h = 0;
    let i = Math.min(start + MIN, data.length);
    const end = Math.min(start + MAX_CHUNK, data.length);
    for (; i < end; i++) {
      h = ((h << 1) + (GEAR[data[i] ?? 0] ?? 0)) >>> 0;
      if (((h >>> 16) & MASK) === 0) {
        i++;
        break;
      }
    }
    out.push(data.subarray(start, i));
    start = i;
  }
  return out;
}

export class Cas {
  /** 削除候補に載っているハッシュ。書くときは既にあっても書き直す（§6.4） */
  condemned = new Set<string>();
  constructor(private readonly io: StoreIO) {}

  path(h: string): string {
    const hex = h.slice(3);
    return `${CAS_DIR}/${hex.slice(0, 2)}/${hex}.${GENERATION}.zst`;
  }
  /** 書いて読み戻す。成功して初めて参照してよい（§4.4 の 1） */
  async put(data: Uint8Array, limit = MAX_CHUNK): Promise<string> {
    const h = hash(data);
    if (!this.condemned.has(h) && (await this.check(h, limit)) === "ok") return h;
    await this.io.write(this.path(h), compress(data));
    if ((await this.check(h, limit)) !== "ok") throw new Error("CAS_WRITE_FAILED");
    this.condemned.delete(h);
    return h;
  }
  /** 読むたびに展開してハッシュを計算し直す（§6.2） */
  async get(h: string, limit = MAX_CHUNK): Promise<Uint8Array | null> {
    const r = await this.load(h, limit);
    return r instanceof Uint8Array ? r : null;
  }
  async check(h: string, limit = MAX_MANIFEST): Promise<ChunkState> {
    const r = await this.load(h, limit);
    return r instanceof Uint8Array ? "ok" : r;
  }
  private async load(h: string, limit: number): Promise<Uint8Array | "missing" | "corrupt"> {
    if (!isHash(h)) return "corrupt";
    const raw = await this.io.read(this.path(h));
    if (raw) {
      const data = decompress(raw, limit);
      if (data && hash(data) === h) return data;
    }
    // 「{ハッシュ}.z1 2.zst」のような競合コピーの中に正しいものがあれば使う
    const dir = `${CAS_DIR}/${h.slice(3, 5)}`;
    if (raw) {
      for (const f of (await this.io.list(dir)).files) {
        if (!f.startsWith(h.slice(3)) || `${dir}/${f}` === this.path(h)) continue;
        const alt = await this.io.read(`${dir}/${f}`);
        const data = alt && decompress(alt, limit);
        if (alt && data && hash(data) === h) {
          await this.io.write(this.path(h), alt);
          return data;
        }
      }
    }
    return raw ? "corrupt" : "missing";
  }
  async putContent(data: Uint8Array, attachment = false): Promise<Content> {
    const chunks: string[] = [];
    for (const c of split(data, attachment && data.length > MAX_CHUNK)) chunks.push(await this.put(c));
    return { len: data.length, chunks };
  }
  async getContent(c: Content): Promise<Uint8Array | null> {
    const parts: Uint8Array[] = [];
    let n = 0;
    for (const h of c.chunks) {
      const p = await this.get(h);
      if (!p) return null;
      parts.push(p);
      n += p.length;
    }
    if (n !== c.len) return null;
    const out = new Uint8Array(n);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
  putManifest(m: Manifest): Promise<string> {
    return this.put(utf8(canonical(m)), MAX_MANIFEST);
  }
  async getManifest(h: string): Promise<Manifest | null> {
    const b = await this.get(h, MAX_MANIFEST);
    if (!b) return null;
    try {
      const m = JSON.parse(fromUtf8(b)) as Manifest;
      const content = (c: Content | undefined) => !!c && Number.isSafeInteger(c.len) && Array.isArray(c.chunks) && c.chunks.every(isHash);
      if (m.kind !== "folder-zones-manifest" || m.v !== 1 || typeof m.path !== "string" || !content(m.body)) return null;
      if (m.ext && !m.ext.every((x) => typeof x.path === "string" && content(x))) return null;
      return m;
    } catch {
      return null;
    }
  }
  /** マニフェストと全チャンクを読み戻して確かめる（§6.5） */
  async verify(h: string): Promise<{ state: ChunkState; bad: string[] }> {
    const m = await this.getManifest(h);
    if (!m) return { state: await this.check(h), bad: [h] };
    const bad: string[] = [];
    let state: ChunkState = "ok";
    for (const c of chunksOf(m)) {
      const s = await this.check(c, MAX_CHUNK);
      if (s === "ok") continue;
      bad.push(c);
      if (state !== "corrupt") state = s;
    }
    return { state, bad };
  }
  /** 根のマニフェストから到達できるチャンク。1つでも読めなければ null（消してよいか判断できない） */
  async reachable(roots: Iterable<string>): Promise<Set<string> | null> {
    const out = new Set<string>();
    for (const r of new Set(roots)) {
      const m = await this.getManifest(r);
      if (!m) return null;
      out.add(r);
      chunksOf(m).forEach((c) => out.add(c));
    }
    return out;
  }
  async all(): Promise<string[]> {
    const out: string[] = [];
    for (const d of (await this.io.list(CAS_DIR)).folders) {
      for (const f of (await this.io.list(`${CAS_DIR}/${d}`)).files) {
        const m = /^([0-9a-f]{64})\.z1\.zst$/.exec(f);
        if (m) out.push("b3:" + (m[1] ?? ""));
      }
    }
    return out.sort();
  }
  remove(h: string): Promise<void> {
    return this.io.remove(this.path(h));
  }
  /** 直せない破損は、消さずに退避する */
  async setAside(h: string): Promise<void> {
    const raw = await this.io.read(this.path(h));
    if (raw) await this.io.write(`${TRASH_DIR}/${h.slice(3)}.${GENERATION}.zst`, raw);
    await this.io.remove(this.path(h));
  }
}
export const chunksOf = (m: Manifest): string[] => [...m.body.chunks, ...(m.ext ?? []).flatMap((x) => x.chunks)];
