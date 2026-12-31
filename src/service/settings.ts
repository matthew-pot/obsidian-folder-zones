import type { ZoneColors } from "../core/colors";
import type { DateFormat } from "../core/dates";
import { isTime, type Reminder } from "../core/remind";
import { ZONES, type Zone } from "../core/types";
import type { SubRecord } from "./subfolders";

export type SortKey = "name" | "mtime" | "ctime" | "type" | "lease" | "energy" | "refs" | "archived";
/** 手で並べた順。ids は識別子かパス。off は、ほかの並び順を選んでいる間 */
export interface Order { ids: string[]; off?: boolean }
export interface PlaceView { sort?: SortKey; desc?: boolean; mode?: "icon" | "list"; group?: "folder" | "tag" | "month" | "area" }
export interface Settings {
  version: 1;
  setupDone: boolean;
  /** 取り込みを「後で決める」にした。案内だけを消し、ノートの自動の登録は始めない */
  setupLater: boolean;
  /** プラグインのキーを消した後。ファイルを見張らず、何も書かない */
  paused: boolean;
  /** キーを消したときの、識別子とファイルの対応。再開するときに書き戻す */
  stripped: Record<string, string>;
  /** 取り込みで Project と推定したが、終了条件と期限がまだ無いもの */
  unset: string[];
  transparent: string[];
  unmanaged: string[];
  looseFolder: string;
  naming: "slug" | "uuid";
  leaseDays: number;
  wipLimit: number;
  graceDays: number;
  /** 期限が近い Project を知らせる。remindDays は何日前か（0 は当日） */
  remind: boolean;
  remindDays: number[];
  remindTime: string;
  remindOverdue: boolean;
  /** Obsidian の外にも、パソコンの通知を出す */
  systemNotify: boolean;
  reminders: Reminder[];
  /** 期限かリマインダーのあるサブフォルダ。リマインダーは、この鍵を obj に持つ */
  subfolders: Record<string, SubRecord>;
  threshold: number;
  novelty: boolean;
  templateFolder: string;
  pinDepth: number;
  dehydrate: boolean;
  dehydrateDays: number;
  autoPurgeDays: 0 | 30 | 90;
  gc: boolean;
  zoneColors: boolean;
  colors: ZoneColors;
  zoneNotes: boolean;
  dateFormat: DateFormat;
  foldersFirst: boolean;
  openAfterCreate: boolean;
  /** 初期画面。none は Obsidian のまま、start は起動したとき、always は新しいタブも */
  homeAs: "none" | "start" | "always";
  /** 起動したとき、左サイドバーでツリーのタブを前に出す */
  treeFirst: boolean;
  autoPanel: boolean;
  treeFollow: boolean;
  treeRefs: boolean;
  signals: { recency: boolean; spread: boolean; compare: boolean };
  views: Record<string, PlaceView>;
  /** 手で並べた順。場所ごとに持つ */
  orders: Record<string, Order>;
  /** ホームとツリーでのゾーンの位置。空なら標準 */
  zoneOrder: Zone[];
}
export const DEFAULTS: Settings = {
  version: 1, setupDone: false, setupLater: false, paused: false, stripped: {}, unset: [], transparent: [], unmanaged: [], looseFolder: "", naming: "slug", leaseDays: 14, wipLimit: 0,
  graceDays: 7, remind: true, remindDays: [3, 1, 0], remindTime: "09:00", remindOverdue: true, systemNotify: true, reminders: [], subfolders: {}, threshold: 200, novelty: true, templateFolder: "", pinDepth: 1, dehydrate: false, dehydrateDays: 30, autoPurgeDays: 0, gc: false,
  zoneColors: true, colors: {}, zoneNotes: true, dateFormat: "auto", foldersFirst: true, openAfterCreate: true, homeAs: "none", treeFirst: false, autoPanel: true, treeFollow: true, treeRefs: false,
  signals: { recency: false, spread: false, compare: false }, views: {}, orders: {}, zoneOrder: [],
};
/** 保存された設定を読む。壊れた値は既定に戻し、知らないキーはそのまま残す */
export function readSettings(saved: unknown): Settings {
  const from = isMap(saved) ? saved : {};
  const out: Record<string, unknown> = { ...from };
  for (const [k, d] of Object.entries(structuredClone(DEFAULTS))) {
    const v = from[k];
    const same = Array.isArray(d) ? Array.isArray(v) : isMap(d) ? isMap(v) : typeof d === "number" ? Number.isFinite(v) : typeof v === typeof d;
    if (!same) out[k] = d;
  }
  const s = out as unknown as Settings;
  const strings = (l: unknown[]): string[] => l.filter((x): x is string => typeof x === "string");
  for (const k of ["unset", "transparent", "unmanaged"] as const) s[k] = strings(s[k]);
  s.zoneOrder = s.zoneOrder.filter((z) => ZONES.includes(z));
  s.remindDays = s.remindDays.filter((n) => Number.isInteger(n) && n >= 0);
  if (!isTime(s.remindTime)) s.remindTime = DEFAULTS.remindTime;
  if (!["none", "start", "always"].includes(s.homeAs)) s.homeAs = DEFAULTS.homeAs;
  s.leaseDays = Math.min(36500, Math.max(1, s.leaseDays));
  s.reminders = s.reminders.filter((r) => isMap(r) && typeof r.id === "string" && typeof r.obj === "string" && Number.isFinite(r.at));
  s.subfolders = Object.fromEntries(Object.entries(s.subfolders).flatMap(([id, r]) =>
    (isMap(r) && typeof r.path === "string" && r.path ? [[id, { path: r.path, ...(Number.isFinite(r.due) ? { due: r.due } : {}), ...(r.trashed === true ? { trashed: true } : {}) }]] : [])));
  s.stripped = Object.fromEntries(Object.entries(s.stripped).filter(([, p]) => typeof p === "string"));
  s.views = Object.fromEntries(Object.entries(s.views).filter(([, v]) => isMap(v)));
  s.orders = Object.fromEntries(Object.entries(s.orders).flatMap(([k, o]) => (isMap(o) && Array.isArray(o.ids) ? [[k, { ...o, ids: strings(o.ids) }]] : [])));
  s.signals = { ...DEFAULTS.signals, ...Object.fromEntries(Object.entries(s.signals).filter(([, v]) => typeof v === "boolean")) };
  return s;
}
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** 5つのゾーンを、欠けも重なりもなく返す */
export const zoneOrder = (saved: Zone[]): Zone[] => [...new Set([...saved.filter((z) => ZONES.includes(z)), ...ZONES])];
/** 2つのゾーンの位置を入れ替える */
export const swapped = (order: Zone[], a: Zone, b: Zone): Zone[] => order.map((z) => (z === a ? b : z === b ? a : z));
/** from が to に変わったときの、その下も含めたパスの読み替え */
export const moved = (from: string, to: string) => (p: string): string => (p === from || p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
/** 名前や置き場所が変わったものを、設定に書いてあるパスでも追いかける。変わったら true */
export function followPaths(s: Settings, from: string, to: string): boolean {
  const at = moved(from, to);
  let changed = followOrders(s.orders, from, to);
  const put = (old: string, set: (v: string) => void): void => {
    const now = at(old);
    if (now === old) return;
    set(now);
    changed = true;
  };
  for (const k of ["transparent", "unmanaged"] as const) s[k].forEach((p, i) => put(p, (v) => (s[k][i] = v)));
  for (const k of ["looseFolder", "templateFolder"] as const) put(s[k], (v) => (s[k] = v));
  for (const [id, p] of Object.entries(s.stripped)) put(p, (v) => (s.stripped[id] = v));
  for (const [id, r] of Object.entries(s.subfolders)) put(r.path, (v) => {
    r.path = v;
    // 移った先に、行方の分からない古い記録が残っていれば、動いてきた方にまとめる
    for (const [other, x] of Object.entries(s.subfolders)) if (other !== id && x.path === v) {
      delete s.subfolders[other];
      for (const m of s.reminders) if (m.obj === other) m.obj = id;
    }
  });
  return changed;
}
/** 手で並べた順の中を追いかける */
export function followOrders(orders: Record<string, Order>, from: string, to: string): boolean {
  const at = moved(from, to);
  let changed = false;
  for (const [k, o] of Object.entries(orders)) {
    // まとまりの並びの中身は、タグや月で、パスではない
    const ids = /^zone:[a-z]+:/.test(k) ? o.ids : o.ids.map(at);
    const key = k.startsWith("folder:") ? `folder:${at(k.slice(7))}` : k;
    if (key === k && ids.every((x, i) => x === o.ids[i])) continue;
    delete orders[k];
    orders[key] = { ...o, ids };
    changed = true;
  }
  return changed;
}
export const zoneViewKey = (z: Zone): string => `zone:${z}`;
