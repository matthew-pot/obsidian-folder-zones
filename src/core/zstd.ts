// 圧縮器は同梱の WASM に固定する（§6.2）。端末に備わる圧縮機能は使わない
import { compress as zc, compressUsingDict, createCCtx, decompress as zd, freeCCtx } from "@bokuweb/zstd-wasm";
import wasm from "wasm:zstd";
import { initialize } from "zstd-module";
import { gunzipBase64 } from "./util";

/** 圧縮器の世代。圧縮器か引数を変えたら上げる */
export const GENERATION = "z1";
export const LEVEL = 3;
let ready: Promise<void> | null = null;
export const loadZstd = (): Promise<void> => (ready ??= initialize(() => gunzipBase64(wasm)));

export const compress = (data: Uint8Array): Uint8Array => zc(data, LEVEL);

/** zstd フレームのヘッダーから展開後の大きさを読む。書かれていなければ null */
export function contentSize(b: Uint8Array): number | null {
  if (b.length < 6 || b[0] !== 0x28 || b[1] !== 0xb5 || b[2] !== 0x2f || b[3] !== 0xfd) return null;
  const d = b[4] ?? 0;
  const single = (d >> 5) & 1;
  const code = d >> 6;
  const n = code === 0 ? (single ? 1 : 0) : 1 << code;
  if (!n) return null;
  let at = 5 + (single ? 0 : 1) + ([0, 1, 2, 4][d & 3] ?? 0);
  let v = 0;
  for (let i = 0; i < n; i++) v += (b[at++] ?? 0) * 2 ** (8 * i);
  return code === 1 ? v + 256 : v;
}
/** 展開後の大きさを先に確かめてから展開する。合わなければ null（破損として扱う） */
export function decompress(b: Uint8Array, limit: number): Uint8Array | null {
  const size = contentSize(b);
  if (size === null || size > limit) return null;
  if (size === 0) return new Uint8Array(0);
  try {
    const out = zd(b, { defaultHeapSize: size });
    return out.length === size ? out : null;
  } catch {
    return null;
  }
}
/** 辞書を使って圧縮した長さ（§8.3 の新規性の補正） */
export function sizeWithDict(x: Uint8Array, dict: Uint8Array): number {
  const c = createCCtx();
  try {
    return compressUsingDict(c, x, dict, LEVEL).length;
  } finally {
    freeCCtx(c);
  }
}
/** ν = min(1, C(x|D)/C(x))。短い入力は圧縮長の誤差が大きいので補正しない */
export function novelty(inserted: Uint8Array, dict: Uint8Array): number {
  if (inserted.length < 64 || !dict.length) return 1;
  return Math.min(1, sizeWithDict(inserted, dict) / compress(inserted).length);
}
