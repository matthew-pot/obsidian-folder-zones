import { fromUtf8 } from "./util";

export const PREFIX = "folderzones_";
export type Fm = Record<string, unknown>;

/** frontmatter と本文をバイト列のまま分ける。本文は閉じ区切りの行の次から（§6.1） */
export function splitNote(b: Uint8Array): { head: Uint8Array; yaml: string | null; body: Uint8Array } {
  const none = { head: new Uint8Array(0), yaml: null, body: b };
  const lineEnd = (i: number): number => {
    const n = b.indexOf(10, i);
    return n < 0 ? b.length : n + 1;
  };
  const isFence = (i: number, end: number): boolean => b[i] === 45 && b[i + 1] === 45 && b[i + 2] === 45 && fromUtf8(b.subarray(i + 3, end)).trim() === "";
  let i = lineEnd(0);
  if (!isFence(0, i) || i === b.length) return none;
  const start = i;
  while (i < b.length) {
    const end = lineEnd(i);
    if (isFence(i, end)) return { head: b.subarray(0, end), yaml: fromUtf8(b.subarray(start, i)), body: b.subarray(end) };
    i = end;
  }
  return none;
}
/** プラグインのキーと Obsidian が足す位置情報を除いた frontmatter */
export function userFm(fm: Fm | null): Fm {
  const out: Fm = {};
  for (const [k, v] of Object.entries(fm ?? {})) if (!k.startsWith(PREFIX) && k !== "position") out[k] = v;
  return out;
}
export const tagsOf = (v: unknown): string[] => {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : [];
  return [...new Set(list.filter((x) => typeof x === "string" || typeof x === "number").map((x) => String(x).replace(/^#/, "").trim()).filter(Boolean))];
};
export const listOf = (v: unknown): string[] => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]).filter((x): x is string => typeof x === "string");
