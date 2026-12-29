import { getLanguage } from "obsidian";
import { dateStyle, formatDay, formatMonth, type DateFormat } from "./core/dates";
import type { Zone } from "./core/types";
import { LOCALES, pickLocale, render, type Key, type Locale } from "./locales";
import { EN } from "./locales/en";

export type { Key };
let locale: Locale | null = null;
export function t(key: Key, args: Record<string, string | number> = {}): string {
  locale ??= pickLocale(getLanguage());
  return render(LOCALES[locale][key], args, locale);
}
/** 名前などの列挙 */
export const listed = (names: string[]): string => names.join(t("sep.list"));
/** 短い情報を並べて書く */
export const dotted = (parts: string[]): string => parts.join(t("sep.dot"));
/** 見出しと中身 */
export const paired = (a: string, b: string): string => t("sep.pair", { a, b });
/** 後ろに添える補足 */
export const aside = (x: string): string => t("sep.paren", { x });
export const reason = (code: string): string => t(`r.${code}` in EN ? (`r.${code}` as Key) : "r.OTHER");
export const hasKey = (k: string): k is Key => k in EN;
/** 表記は言語にかかわらず英語 */
export const ZONE_NAME: Record<Zone, string> = { projects: "Projects", areas: "Areas", resources: "Resources", archives: "Archives", unsorted: "Unsorted" };
let format: DateFormat = "auto";
/** 設定の「日付の形式」。設定を読んだときと変えたときに渡す */
export const setDateFormat = (f: DateFormat): void => void (format = f);
/** 読むための日付。設定で選んだ形式か、表示言語に合わせた形式で書く */
export const day = (ms: number, f = format): string => formatDay(ms, dateStyle(getLanguage(), f));
/** 年月のグループの値を、読む形にする */
export const monthLabel = (value: string): string => formatMonth(value, dateStyle(getLanguage(), format));
