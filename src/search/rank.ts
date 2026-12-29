// 順位の融合と、状態・文脈による順位のずれ（§9）
import { DAY, type ZoneState } from "../core/types";
import { hash } from "../core/util";

export const RRF = 60;
export const SHIFT: Record<ZoneState, number> = { PROJECT: 0, AREA: 2, RESOURCE: 4, INBOX: 5, ARCHIVE: 0 };
export const CONTEXT = 5;

export interface Candidate { key: string; /** 1 から始まる全文検索の順位。名前だけで見つかったものは無い */ rank: number | null; exact: boolean; state: ZoneState; near: number }
/** 名前の完全一致を先頭に、残りをずらした順位で並べる。同点なら元の順位 */
export function order(cs: Candidate[]): string[] {
  const score = (c: Candidate): number => (c.rank === null ? 0 : 1 / (RRF + c.rank + SHIFT[c.state] - c.near));
  return [...cs].sort((a, b) => Number(b.exact) - Number(a.exact) || score(b) - score(a) || (a.rank ?? 1e9) - (b.rank ?? 1e9) || (a.key < b.key ? -1 : 1)).map((c) => c.key);
}

// ---- 試行中の信号（§9.4）。既定では使わない ----
/** ACT-R の基底活性。開いた時刻の履歴は端末の中だけに置く */
export const activation = (opened: number[], now: number): number =>
  opened.length ? Math.log(opened.reduce((s, t) => s + Math.pow(Math.max(now - t, 60_000) / DAY, -0.5), 0)) : -Infinity;
/** 起点の周りだけを計算する個人化 PageRank（局所プッシュ） */
export function spread(start: string[], next: (id: string) => string[], alpha = 0.15, eps = 1e-4): Map<string, number> {
  const p = new Map<string, number>();
  const r = new Map<string, number>(start.map((s) => [s, 1 / start.length]));
  const queue = [...start];
  for (let guard = 0; queue.length && guard < 20_000; guard++) {
    const u = queue.shift() ?? "";
    const mass = r.get(u) ?? 0;
    const out = next(u);
    if (mass <= eps * Math.max(1, out.length)) continue;
    r.set(u, 0);
    p.set(u, (p.get(u) ?? 0) + alpha * mass);
    for (const v of out) {
      r.set(v, (r.get(v) ?? 0) + ((1 - alpha) * mass) / out.length);
      queue.push(v);
    }
  }
  return p;
}

// ---- 2つの順位表を混ぜて比べる（§9.5） ----
export interface Draft2 { keys: string[]; team: Map<string, "A" | "B"> }
export function teamDraft(a: string[], b: string[], seed: string): Draft2 {
  const bits = hash(seed).slice(3);
  const team = new Map<string, "A" | "B">();
  const keys: string[] = [];
  const pick = (l: string[], t: "A" | "B"): void => {
    const k = l.find((x) => !team.has(x));
    if (k === undefined) return;
    team.set(k, t);
    keys.push(k);
  };
  const total = new Set([...a, ...b]).size;
  for (let round = 0; keys.length < total; round++) {
    const first = parseInt(bits[round % bits.length] ?? "0", 16) % 2 === 0;
    pick(first ? a : b, first ? "A" : "B");
    pick(first ? b : a, first ? "B" : "A");
  }
  return { keys, team };
}
export const DECISIVE = 90;
/** 引き分けを除いて 90 回たまった時点で、一度だけ判定する（両側5%） */
export function verdict(winsA: number, winsB: number): "A" | "B" | "none" | null {
  const n = winsA + winsB;
  if (n < DECISIVE) return null;
  const hi = Math.max(winsA, winsB);
  let p = 0;
  let c = Math.pow(0.5, n);
  for (let k = 0; k <= n; k++) {
    if (k >= hi) p += c;
    c = (c * (n - k)) / (k + 1);
  }
  return 2 * p < 0.05 ? (winsA > winsB ? "A" : "B") : "none";
}
