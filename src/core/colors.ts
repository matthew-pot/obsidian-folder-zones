import { ZONES, type Zone } from "./types";

/** 選べる色。どれも Obsidian の変数なので、明暗とテーマに合わせて値が変わる */
export const COLORS = { red: "var(--color-red)", orange: "var(--color-orange)", yellow: "var(--color-yellow)", green: "var(--color-green)", cyan: "var(--color-cyan)", blue: "var(--color-blue)", purple: "var(--color-purple)", pink: "var(--color-pink)", gray: "var(--text-faint)" } as const;
export type ColorName = keyof typeof COLORS;
/** ゾーンごとの色。色の名前か #rrggbb。無いゾーンは既定の色 */
export type ZoneColors = Partial<Record<Zone, string>>;

export const isHex = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
export const isColorName = (v: unknown): v is ColorName => typeof v === "string" && Object.hasOwn(COLORS, v);
/** CSS の値。既定の色と、設定ファイルにある知らない値は空にする */
export const colorCss = (v: unknown): string => (isColorName(v) ? COLORS[v] : isHex(v) ? v : "");
/** 画面に渡す変数。空の値は上書きを取り消し、styles.css の既定に戻す */
export const colorProps = (c: ZoneColors): Record<string, string> => Object.fromEntries(ZONES.map((z) => [`--folder-zones-color-${z}`, colorCss(c[z])]));
/** 計算済みの色（rgb(…) か color(srgb …)）を #rrggbb にする。読めなければ灰色 */
export function toHex(css: string): string {
  const srgb = css.startsWith("color(srgb");
  const n = (css.replace("srgb", "").match(/[\d.]+(?:e-?\d+)?/g) ?? []).slice(0, 3).map(Number);
  if (n.length < 3 || !(srgb || css.startsWith("rgb"))) return "#808080";
  return "#" + n.map((x) => Math.min(255, Math.max(0, Math.round(srgb ? x * 255 : x))).toString(16).padStart(2, "0")).join("");
}
