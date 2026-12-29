/** Project だった期間。続行中は end が null（打ち切り） */
export interface Spell { days: number; end: "DONE" | "DROPPED" | "LEFT" | null }
export interface Forecast { n: number; done: number; dropped: number; open: number }

/** 累積発生関数（Aalen–Johansen）。中止と離脱を競合する出来事として扱う（§8.2） */
export function cumulativeIncidence(spells: Spell[], h: number): { done: number; dropped: number } {
  const times = [...new Set(spells.filter((s) => s.end && s.days <= h).map((s) => s.days))].sort((a, b) => a - b);
  let surv = 1;
  let done = 0;
  let dropped = 0;
  for (const t of times) {
    const n = spells.filter((s) => s.days >= t).length;
    const d = spells.filter((s) => s.days === t && s.end === "DONE").length;
    const c = spells.filter((s) => s.days === t && s.end !== null && s.end !== "DONE").length;
    done += (surv * d) / n;
    dropped += (surv * c) / n;
    surv *= 1 - (d + c) / n;
  }
  return { done, dropped };
}
export const MIN_DONE = 5;
export function forecast(spells: Spell[], h: number): Forecast | null {
  if (spells.filter((s) => s.end === "DONE").length < MIN_DONE) return null;
  const { done, dropped } = cumulativeIncidence(spells, h);
  return { n: spells.length, done, dropped, open: Math.max(0, 1 - done - dropped) };
}
