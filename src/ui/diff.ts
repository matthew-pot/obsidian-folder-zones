import { diffComm } from "node-diff3";
export interface DiffLine { kind: " " | "+" | "-"; text: string }
/** 行ごとの差分。変わっていない長い部分は省く */
export function lineDiff(before: string, after: string, around = 3): DiffLine[] {
  const all = diffComm(before.split("\n"), after.split("\n")).flatMap((c): DiffLine[] =>
    "common" in c && c.common ? c.common.map((text) => ({ kind: " ", text })) : "buffer1" in c ? [...c.buffer1.map((text) => ({ kind: "-" as const, text })), ...c.buffer2.map((text) => ({ kind: "+" as const, text }))] : [],
  );
  const near = all.map((_, i) => all.slice(Math.max(0, i - around), i + around + 1).some((l) => l.kind !== " "));
  const out: DiffLine[] = [];
  all.forEach((l, i) => {
    if (near[i]) out.push(l);
    else if (near[i - 1] || (i === 0 && near.includes(true))) out.push({ kind: " ", text: "⋯" });
  });
  return out.length ? out : all.slice(0, 0);
}
