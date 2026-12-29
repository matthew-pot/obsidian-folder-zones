import { DAY } from "./types";

/** 日時を決めて自分で置くリマインダー */
export interface Reminder { id: string; obj: string; at: number; note?: string }
export interface RemindRules { remind: boolean; remindDays: number[]; remindTime: string; remindOverdue: boolean }
export interface Deadline { id: string; lease: number | null }
/** この端末で知らせたもの。at は、その期限について最後に確かめた時刻 */
export interface Seen { due: Record<string, { lease: number; at: number }>; done: string[] }
/** days は期限までの日数（過ぎていれば負）。自分で置いたものには reminder が付く */
export interface Alert { obj: string; days: number | null; reminder?: Reminder }

const KEEP = 7 * DAY;
export const isTime = (s: unknown): s is string => typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
/** 「3, 1, 0」のような入力を、大きい順の日数にする */
export function parseDays(text: string): number[] {
  const n = (text.normalize("NFKC").match(/\d+/g) ?? []).map(Number).filter((x) => x <= 365);
  return [...new Set(n)].sort((a, b) => b - a);
}
/** 期限の日から数えて shift 日ずらした日の、決まった時刻。夏時間をまたいでも時刻は変わらない */
export function atTime(ms: number, shift: number, time: string): number {
  const d = new Date(ms);
  const [h, m] = (isTime(time) ? time : "09:00").split(":").map(Number);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + shift, h, m).getTime();
}
export const daysLeft = (lease: number, now: number): number => Math.round((new Date(lease).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / DAY);
/** 期限から自動で決まる、知らせる時刻。早い順 */
export function slots(lease: number, r: RemindRules): number[] {
  if (!r.remind) return [];
  return [...r.remindDays.map((n) => atTime(lease, -n, r.remindTime)), ...(r.remindOverdue ? [atTime(lease, 1, r.remindTime)] : [])].sort((a, b) => a - b);
}
/**
 * いま知らせるもの。閉じていた間に過ぎた分も出すが、1つの期限につき1回にまとめる。
 * starting は起動して最初の確認。それ以外で初めて見る期限は、いま決めたばかりなので、過ぎた分は出さない
 */
export function check(all: Deadline[], reminders: Reminder[], rules: RemindRules, seen: Seen | null, now: number, starting: boolean): { alerts: Alert[]; seen: Seen; keep: Reminder[] } {
  const alerts: Alert[] = [];
  const due: Seen["due"] = {};
  const byId = new Map(all.map((d) => [d.id, d]));
  const left = (id: string): number | null => {
    const l = byId.get(id)?.lease ?? null;
    return l === null ? null : daysLeft(l, now);
  };
  const done = new Set(seen?.done ?? []);
  for (const r of [...reminders].sort((a, b) => a.at - b.at)) {
    if (r.at > now || done.has(r.id) || !byId.has(r.obj)) continue;
    done.add(r.id);
    alerts.push({ obj: r.obj, days: left(r.obj), reminder: r });
  }
  const said = new Set(alerts.map((a) => a.obj));
  if (rules.remind) for (const { id, lease } of all) {
    if (lease === null) continue;
    const old = seen?.due[id];
    const from = old?.lease === lease ? old.at : starting ? -Infinity : now;
    due[id] = { lease, at: now };
    if (slots(lease, rules).some((s) => s > from && s <= now) && !said.has(id)) alerts.push({ obj: id, days: daysLeft(lease, now) });
  }
  // 他の端末がまだ知らせていないかもしれないので、済んだものもしばらく残す
  const keep = reminders.filter((r) => r.at > now - KEEP || (!done.has(r.id) && byId.has(r.obj)));
  const ids = new Set(keep.map((r) => r.id));
  return { alerts, seen: { due, done: [...done].filter((id) => ids.has(id)) }, keep };
}
