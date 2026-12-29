/** us 12/22/2026、uk 22/12/2026、dot 22.12.2026、dotsp 22. 12. 2026、dotend 22. 12. 2026.、dash 22-12-2026、iso 2026-12-22 */
export type DateStyle = "us" | "uk" | "dot" | "dotsp" | "dotend" | "dash" | "iso";
/** 設定で選べるもの。auto は表示言語に合わせる。dotend は特定の言語だけの書き方なので、auto のときだけ使う */
export const DATE_FORMATS = ["auto", "us", "uk", "dot", "dotsp", "dash", "iso"] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];
const two = (n: number): string => String(n).padStart(2, "0");
const NBSP = "\u00a0";

/** 米国英語は月が先、ここに無い言語は日が先で「/」区切り。区切りは Unicode の CLDR による */
const BY_LANG: Record<string, DateStyle> = {};
const put = (style: DateStyle, langs: string): void => {
  for (const l of langs.split(" ")) BY_LANG[l] = style;
};
put("iso", "ja ko zh mn sv lt hu fa");
put("dot", "be bg da de et fi he is ka lv mk nb nn no pl ro ru sq tr uk");
put("dotsp", "cs sk sl");
put("dotend", "sr hr bs");
put("dash", "nl");
export function dateStyle(lang: string, format: DateFormat = "auto"): DateStyle {
  // 設定ファイルに知らない値があれば auto とみなす
  if (format !== "auto" && DATE_FORMATS.includes(format)) return format;
  const l = lang.replace(/_/g, "-").toLowerCase();
  const base = l.split("-")[0] ?? "";
  return BY_LANG[base] ?? (base === "en" && l !== "en-gb" ? "us" : "uk");
}
/** 2026-12-22。入力欄の値、ファイル名など、機械が読むところに使う */
export const isoDay = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getFullYear()).padStart(4, "0")}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
const SEP = { us: "/", uk: "/", dot: ".", dash: "-" };
export function formatDay(ms: number, style: DateStyle): string {
  const iso = isoDay(ms);
  if (style === "iso") return iso;
  const [y = "", m = "", d = ""] = iso.split("-");
  if (style === "dotsp" || style === "dotend") return `${Number(d)}.${NBSP}${Number(m)}.${NBSP}${y}${style === "dotend" ? "." : ""}`;
  return (style === "us" ? [m, d, y] : [d, m, y]).join(SEP[style]);
}
/** 年月のグループの値（2026-12）を、読む形にする。空白を入れる言語でも、年月は 12/2026 か 12.2026. と書く（CLDR） */
export function formatMonth(value: string, style: DateStyle): string {
  const m = /^(\d{4})-(\d{2})$/.exec(value);
  if (!m || style === "iso") return value;
  const [, y = "", mo = ""] = m;
  if (style === "dotsp") return `${mo}/${y}`;
  if (style === "dotend") return `${mo}.${y}.`;
  return mo + SEP[style] + y;
}
