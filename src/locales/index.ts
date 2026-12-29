import { DE } from "./de";
import { EN, type Key, type Texts } from "./en";
import { ES } from "./es";
import { FR } from "./fr";
import { JA } from "./ja";
import { KO } from "./ko";
import { PT_BR } from "./pt-BR";
import { RU } from "./ru";
import { UK } from "./uk";
import { ZH_CN } from "./zh-CN";
import { ZH_TW } from "./zh-TW";

/** 対応している言語。es はラテンアメリカのスペイン語 */
export const LOCALES = { en: EN, ja: JA, "zh-CN": ZH_CN, "zh-TW": ZH_TW, ko: KO, de: DE, fr: FR, es: ES, "pt-BR": PT_BR, ru: RU, uk: UK } satisfies Record<string, Texts>;
export type Locale = keyof typeof LOCALES;

/** Obsidian の表示言語（zh、zh-TW、pt、pt-BR など）から選ぶ。無い言語は英語にする */
export function pickLocale(lang: string): Locale {
  const l = lang.replace(/_/g, "-").toLowerCase();
  const base = l.split("-")[0] ?? "";
  if (base === "zh") return /-(tw|hk|mo|hant)\b/.test(l) ? "zh-TW" : "zh-CN";
  if (base === "pt") return "pt-BR";
  return base in LOCALES ? (base as Locale) : "en";
}
const rules = new Map<Locale, Intl.PluralRules>();
/** 数に合う形を選ぶ。形は2つ（1、それ以外）か3つ（ロシア語とウクライナ語の one、few、many） */
function plural(n: number, forms: string[], locale: Locale): string {
  let r = rules.get(locale);
  if (!r) rules.set(locale, (r = new Intl.PluralRules(locale)));
  const c = r.select(n);
  const i = c === "one" ? 0 : c === "few" ? 1 : forms.length - 1;
  return forms[Math.min(i, forms.length - 1)] ?? "";
}
/** {name} は値、{n|note|notes} は n に合う形に置き換える */
export function render(text: string, args: Record<string, string | number>, locale: Locale): string {
  return text.replace(/\{(\w+)((?:\|[^{}|]*)*)\}/g, (all, k: string, forms: string) => {
    const v = args[k];
    if (v === undefined) return all;
    return forms ? plural(Number(v), forms.slice(1).split("|"), locale) : String(v);
  });
}
export type { Key, Texts };
