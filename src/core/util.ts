import { blake3 } from "@noble/hashes/blake3.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
export const utf8 = (s: string): Uint8Array => enc.encode(s);
export const fromUtf8 = (b: Uint8Array): string => dec.decode(b);

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export function toHex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += HEX[x];
  return s;
}
export function fromHex(s: string): Uint8Array {
  const b = new Uint8Array(s.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return b;
}
/** BLAKE3-256。表記は「b3:」＋16進64桁 */
export const hash = (data: Uint8Array | string): string => "b3:" + toHex(blake3(typeof data === "string" ? utf8(data) : data));
export const isHash = (s: unknown): s is string => typeof s === "string" && /^b3:[0-9a-f]{64}$/.test(s);
export const hashBlob = (h: string): Uint8Array => fromHex(h.slice(3));
export const blobHash = (b: Uint8Array): string => "b3:" + toHex(b);

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();
export function crc32(s: string): string {
  let c = 0xffffffff;
  for (const b of utf8(s)) c = (CRC[(c ^ b) & 255] ?? 0) ^ (c >>> 8);
  return ((c ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

/** キー順を固定した JSON。ハッシュの対象はすべてこれで直列化する */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x === undefined ? null : x)).join(",")}]`;
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export function randomBytes(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}
function formatUuid(b: Uint8Array, version: number): string {
  b[6] = ((b[6] ?? 0) & 0x0f) | (version << 4);
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = toHex(b.slice(0, 16));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** 画面からの新規作成に使う、時刻順の識別子 */
export function uuid7(now: number, random = randomBytes(16)): string {
  const b = random.slice(0, 16);
  for (let i = 0, t = now; i < 6; i++, t = Math.floor(t / 256)) b[5 - i] = t % 256;
  return formatUuid(b, 7);
}
export type DerivedUse = "register" | "quarantine" | "duplicate";
/** どの端末が計算しても同じになる識別子（§10.3） */
export function derivedId(use: DerivedUse, key: string[], taken: (id: string) => boolean = () => false): string {
  for (let n = 0; ; n++) {
    const id = formatUuid(blake3(utf8(["folder-zones-id/1", use, ...key, String(n)].join("\0"))).slice(0, 16), 8);
    if (!taken(id)) return id;
  }
}
export const isUuid = (s: unknown): s is string =>
  typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[78][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);

/** 全角空白も空白とみなす（§8.2） */
export const isBlank = (s: string | null | undefined): boolean => !s || /^[\s\u3000]*$/.test(s);

/** 同時に1つだけ実行する待ち行列 */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}
export async function gunzipBase64(b64: string): Promise<Uint8Array> {
  const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
