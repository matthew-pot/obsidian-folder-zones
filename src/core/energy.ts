import { DAY } from "./types";

export const HALF_LIFE = 7 * DAY;
const LAMBDA = Math.LN2 / HALF_LIFE;

/** E(t) = E(t0)·e^(−λ(t−t0)) + Δ（§8.3） */
export function addEnergy(energy: number, from: number, at: number, amount: number): number {
  const later = Math.max(from, at);
  return energy * Math.exp(-LAMBDA * (later - from)) + amount * Math.exp(-LAMBDA * (later - at));
}
export const energyAt = (energy: number, from: number, now: number): number => energy * Math.exp(-LAMBDA * Math.max(0, now - from));

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
export function graphemes(s: string): string[] {
  return segmenter ? Array.from(segmenter.segment(s), (x) => x.segment) : [...s];
}

export interface EditDelta { inserted: string; amount: number }
/** 2つの版の差（挿入と削除の書記素数の合計）。空白だけの変更は数えない */
export function editDelta(before: string, after: string): EditDelta {
  const a = before.split("\n");
  const b = after.split("\n");
  // 行の多重集合の差をとってから、残った行どうしの前後の一致を除く。長い本文でも線形で済む
  const count = new Map<string, number>();
  for (const l of a) count.set(l, (count.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of b) {
    const n = count.get(l) ?? 0;
    if (n > 0) count.set(l, n - 1);
    else added.push(l);
  }
  const removed: string[] = [];
  for (const [l, n] of count) for (let i = 0; i < n; i++) removed.push(l);
  let inserted = "";
  let amount = 0;
  for (let i = 0; i < Math.max(added.length, removed.length); i++) {
    const x = graphemes(removed[i] ?? "");
    const y = graphemes(added[i] ?? "");
    let s = 0;
    while (s < x.length && s < y.length && x[s] === y[s]) s++;
    let e = 0;
    while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
    const ins = y.slice(s, y.length - e);
    const del = x.slice(s, x.length - e);
    amount += ins.filter((c) => c.trim()).length + del.filter((c) => c.trim()).length;
    inserted += ins.join("") + "\n";
  }
  return { inserted: inserted.trim(), amount };
}
