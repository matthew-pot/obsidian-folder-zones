// サブフォルダの期限。識別子を持たないので、設定にパスで控える
import { extname, isInside } from "../core/paths";
import type { Settings } from "./settings";
import type { Item, Zones } from "./zones";

/** due が無いものは、リマインダーだけを置いたフォルダ。trashed は、フォルダごとゴミ箱に入れた印 */
export interface SubRecord { path: string; due?: number; trashed?: true }
export interface Sub { id: string; path: string; due: number | null; name: string; top: string }

export function recordOf(s: Settings, path: string): [string, SubRecord] | null {
  for (const id in s.subfolders) {
    const r = s.subfolders[id];
    if (r?.path === path) return [id, r];
  }
  return null;
}
/** 記録が無ければ newId で作る。リマインダーは、返した識別子を指す */
export function ensure(s: Settings, path: string, newId: string): string {
  const has = recordOf(s, path);
  if (has) return has[0];
  s.subfolders[newId] = { path };
  return newId;
}
export function setDue(s: Settings, path: string, due: number | null, newId: string): string {
  const id = ensure(s, path, newId);
  s.subfolders[id] = { path, ...(due === null ? {} : { due }) };
  return id;
}
/** 期限もリマインダーも無くなった記録を片付ける */
export function prune(s: Settings): void {
  const used = new Set(s.reminders.map((r) => r.obj));
  for (const [id, r] of Object.entries(s.subfolders)) if (r.due === undefined && !used.has(id)) delete s.subfolders[id];
}
/** 期限を付けられるのは、最上位フォルダの下にあり、凍結もゴミ箱入りもしていないフォルダだけ */
export const canDue = (z: Zones, i: Item): boolean => i.folder && !i.root && !!i.top && i.state !== "ARCHIVE" && !i.missing && !i.ref && !trashed(z, i);
const notesIn = (z: Zones, path: string): string[] => z.filesUnder(path).flatMap((f) => (extname(f.path) === "md" ? [f.path] : []));
/** 操作ログでは中のノートだけに印が付き、ノートを1つずつ捨てたときと見分けられない。フォルダごと捨てたことは記録の側に残す */
function trashed(z: Zones, i: Item): boolean {
  if (i.top && z.folderObj(i.top)?.discarded_at) return true;
  return !!recordOf(z.settings, i.path)?.[1].trashed && notesIn(z, i.path).every((p) => !!z.objAt(p)?.discarded_at);
}
/** フォルダごとゴミ箱に入れた。戻す関数を返す */
export function markTrashed(z: Zones, folder: string): () => void {
  return change(z, Object.values(z.settings.subfolders).filter((r) => !r.trashed && isInside(r.path, folder)), true);
}
/** 中の path をゴミ箱から戻した。戻す関数を返す */
export function unmarkTrashed(z: Zones, path: string): () => void {
  return change(z, Object.values(z.settings.subfolders).filter((r) => r.trashed && isInside(path, r.path)), false);
}
function change(z: Zones, list: SubRecord[], on: boolean): () => void {
  const put = (to: boolean): void => {
    for (const r of list) if (to) r.trashed = true;
    else delete r.trashed;
    if (list.length) z.saveSoon();
  };
  put(on);
  return () => put(!on);
}
/** メインフォルダの完全な削除で、ノートが1つも残らなくなるサブフォルダ */
export const emptiedBy = (z: Zones, folder: string, purged: (id: string) => boolean): string[] =>
  Object.values(z.settings.subfolders).flatMap((r) => (isInside(r.path, folder) && notesIn(z, r.path).every((p) => purged(z.objAt(p)?.id ?? "")) ? [r.path] : []));
/** 完全に削除した後の片付け。gone は、フォルダごと消した場所 */
export function dropPurged(z: Zones, gone: string[]): void {
  const s = z.settings;
  const drop = Object.entries(s.subfolders).filter(([, r]) => gone.some((g) => isInside(r.path, g)) || (r.trashed && z.host.entry(r.path)?.folder && !notesIn(z, r.path).length)).map(([id]) => id);
  if (!drop.length) return;
  for (const id of drop) delete s.subfolders[id];
  s.reminders = s.reminders.filter((r) => !drop.includes(r.obj));
  z.saveSoon();
}
/** いま有効なもの。知らせる対象になる */
export function activeSubs(z: Zones): Sub[] {
  return Object.entries(z.settings.subfolders).flatMap(([id, r]) => {
    const i = z.itemAt(r.path);
    return i && canDue(z, i) ? [{ id, path: r.path, due: r.due ?? null, name: i.name, top: z.itemAt(i.top ?? "")?.name ?? "" }] : [];
  });
}
/** Obsidian の外で名前が変わったか消えたか、まだ同期で届いていないもの */
export const missingSubs = (z: Zones): (SubRecord & { id: string })[] =>
  Object.entries(z.settings.subfolders).flatMap(([id, r]) => (r.trashed || z.host.entry(r.path)?.folder ? [] : [{ id, ...r }]));

/** 端末ごとの覚え。since は見つからなくなった時刻、told は知らせ済み */
export type Lost = Record<string, { since: number; told?: boolean }>;
/** 同期の遅れと区別するために待つ長さ */
export const LOST_AFTER = 10 * 60_000;
/** starting のときは待ち直す。閉じている間の変更が、まだ届いていないかもしれない */
export function checkLost(gone: { id: string }[], old: Lost | null, now: number, starting: boolean): { lost: Lost; tell: string[] } {
  const lost: Lost = {};
  const tell: string[] = [];
  for (const { id } of gone) {
    const was = old?.[id];
    const x = was && (was.told || !starting) ? { ...was } : { since: now };
    if (!x.told && now - x.since >= LOST_AFTER) {
      x.told = true;
      tell.push(id);
    }
    lost[id] = x;
  }
  return { lost, tell };
}
