// 各場所の中身と並び順（§7.1、§13.4）。Obsidian には依存しない
import { isoDay } from "../core/dates";
import { energyAt } from "../core/energy";
import { extname, isInside } from "../core/paths";
import { DAY, STATE_ZONE, ZONE_STATE, type Obj, type Zone } from "../core/types";
import { trashRoots } from "../service/moves";
import { orphans, staleOf, staleProjects, unsetProjects } from "../service/review";
import { zoneViewKey, type PlaceView, type SortKey } from "../service/settings";
import type { Item, Zones } from "../service/zones";

export type GroupBy = "tag" | "month" | "area";
export type Loc =
  | { kind: "zone"; zone: Zone }
  | { kind: "folder"; path: string; id?: string }
  | { kind: "group"; zone: Zone; by: GroupBy; value: string }
  | { kind: "review" }
  | { kind: "conflicts" }
  | { kind: "trash" }
  | { kind: "search"; query: string };
export interface Group { by: GroupBy; value: string; label: string; count: number; zone: Zone }
export interface Row { key: string; item?: Item; group?: Group; zone?: Zone; count?: number }
export type SectionTitle = "section.contents" | "section.refs" | "section.projects" | "section.stale" | "section.unset" | "section.orphans";
export interface Section { title?: SectionTitle; rows: Row[] }

/** 1つの場所に並ぶ数がこれを超えたら、見つけやすくする手立てをとる */
export const MANY = 21;
export const row = (item: Item): Row => ({ key: item.key, item });
export const canOpen = (r: Row): boolean => !!r.zone || !!r.group || (!!r.item?.folder && !r.item.missing && !r.item.ref);
/** まとまりの中のフォルダは、ほかのまとまりにも出る。中身の鍵にも親を付けて、別の行にする */
export const under = (r: Row, rows: Row[]): Row[] => (r.key === r.item?.key ? rows : rows.map((x) => ({ ...x, key: `${r.key}/${x.key}` })));
/** 開いている場所が、名前の変わったフォルダの中なら読み替える */
export const movedLoc = (l: Loc, at: (p: string) => string): Loc => (l.kind === "folder" ? { ...l, path: at(l.path) } : l);
const live = (i: Item): boolean => !i.obj || (i.obj.discarded_at === null && i.obj.purged_at === null);

export function rootsByZone(z: Zones): Record<Zone, Item[]> {
  const out: Record<Zone, Item[]> = { projects: [], areas: [], resources: [], archives: [], unsorted: [] };
  for (const base of ["", ...z.settings.transparent]) {
    for (const f of z.children.get(base) ?? []) {
      const it = z.item(f);
      if (it?.root && live(it)) out[STATE_ZONE[it.state]].push(it);
    }
  }
  // 操作は届いたが、ファイルがまだ無いもの
  for (const o of z.model.live()) if (o.state !== "MEMBER" && !z.path(o.id)) out[STATE_ZONE[o.effective]].push(z.itemOf(o));
  return out;
}
export const inFolder = (z: Zones, path: string): Item[] => (z.children.get(path) ?? []).flatMap((f) => z.item(f) ?? []).filter(live);
const reference = (z: Zones, o: Obj, from: string, rel: "DEPENDS_ON" | "GOVERNED_BY"): Item => ({ ...z.itemOf(o), key: `ref:${from}:${rel}:${o.id}`, ref: { from, rel } });
export const references = (z: Zones, o: Obj): Item[] => z.model.targets(o.id, "DEPENDS_ON").filter((t) => t.discarded_at === null && t.purged_at === null).map((t) => reference(z, t, o.id, "DEPENDS_ON"));
export const governed = (z: Zones, o: Obj): Item[] => (o.state === "AREA" ? z.model.projectsOf(o.id).map((p) => reference(z, p, o.id, "GOVERNED_BY")) : []);

/** フォルダは名前を変えても、識別子で追いかける */
export function folderPath(z: Zones, l: Extract<Loc, { kind: "folder" }>): string | null {
  const o = l.id ? z.model.get(l.id) : undefined;
  const p = o ? z.place(o) : null;
  return p ?? (z.host.entry(l.path)?.folder ? l.path : null);
}
/** 新しいものを作れる場所なら、今の場所に直して返す。凍結した所、月のまとまり、ゴミ箱などでは作れない */
export function canAdd(z: Zones, l: Loc): Loc | null {
  if (l.kind === "zone") return l.zone === "archives" ? null : l;
  if (l.kind === "group") return l.zone === "archives" || l.by === "month" ? null : l;
  if (l.kind !== "folder") return null;
  const path = folderPath(z, l);
  const i = path === null ? null : z.itemAt(path);
  return path === null || !i || i.state === "ARCHIVE" || (i.obj && i.obj.discarded_at !== null) ? null : { ...l, path };
}
export const locOf = (it: Item): Loc => ({ kind: "folder", path: it.path, ...(it.obj ? { id: it.obj.id } : {}) });
export function sameLoc(a: Loc, b: Loc): boolean {
  if (a.kind === "folder" && b.kind === "folder") return a.id && b.id ? a.id === b.id : a.path === b.path;
  return JSON.stringify(a) === JSON.stringify(b);
}
export function parseLoc(v: unknown): Loc | null {
  if (!v || typeof v !== "object") return null;
  const l = v as Record<string, unknown>;
  const zone = typeof l.zone === "string" && l.zone in ZONE_STATE ? (l.zone as Zone) : null;
  switch (l.kind) {
    case "zone": return zone ? { kind: "zone", zone } : null;
    case "folder": return typeof l.path === "string" ? { kind: "folder", path: l.path, ...(typeof l.id === "string" ? { id: l.id } : {}) } : null;
    case "group": return zone && typeof l.value === "string" && ["tag", "month", "area"].includes(String(l.by)) ? { kind: "group", zone, by: l.by as GroupBy, value: l.value } : null;
    case "search": return typeof l.query === "string" ? { kind: "search", query: l.query } : null;
    case "review":
    case "conflicts":
    case "trash": return { kind: l.kind };
    default: return null;
  }
}

// ---- 表示と並び順 ----
export const viewKey = (z: Zones, l: Loc): string => {
  if (l.kind === "zone") return zoneViewKey(l.zone);
  if (l.kind === "group") return `group:${l.by}`;
  if (l.kind === "folder") return `folder:${STATE_ZONE[z.itemAt(folderPath(z, l) ?? l.path)?.state ?? "INBOX"]}`;
  return l.kind;
};
export const groupsFor = (l: Loc): ("folder" | GroupBy)[] =>
  l.kind !== "zone" ? [] : l.zone === "resources" ? ["folder", "tag"] : l.zone === "archives" ? ["folder", "month"] : l.zone === "projects" ? ["folder", "area"] : [];
/** 手で並べた順の置き場所。並べ替えられない場所なら null */
function orderKey(z: Zones, l: Loc, group: "folder" | GroupBy): string | null {
  if (l.kind === "zone") return `zone:${l.zone}${group === "folder" ? "" : `:${group}`}`;
  if (l.kind === "group") return `group:${l.zone}:${l.by}:${l.value}`;
  if (l.kind !== "folder") return null;
  const path = folderPath(z, l) ?? l.path;
  const [id, plain] = [`folder:${z.folderObj(path)?.id ?? path}`, `folder:${path}`];
  // 登録する前に並べた順は、パスで残っている
  return !z.settings.orders[id] && z.settings.orders[plain] ? plain : id;
}
export interface View extends Required<Omit<PlaceView, "group">> { group: "folder" | GroupBy; order: string | null; manual: boolean }
/** as は、設定に関係なくまとめ方が決まっている画面（ホーム）で渡す */
export function viewOf(z: Zones, l: Loc, count: number, as?: "folder" | GroupBy): View {
  const v = z.settings.views[viewKey(z, l)] ?? {};
  const zone = l.kind === "zone" || l.kind === "group" ? l.zone : l.kind === "folder" ? null : undefined;
  const d: { sort: SortKey; desc: boolean } =
    zone === "projects" ? { sort: "lease", desc: false }
    : zone === "resources" ? { sort: "refs", desc: true }
    : zone === "archives" ? { sort: "archived", desc: true }
    : zone === "unsorted" ? { sort: "ctime", desc: true }
    : { sort: "name", desc: false };
  const asked = as ?? v.group ?? (l.kind === "zone" && l.zone === "archives" && count > MANY ? "month" : "folder");
  const group = groupsFor(l).includes(asked) ? asked : "folder";
  const order = orderKey(z, l, group);
  const own = order === null ? undefined : z.settings.orders[order];
  return { sort: v.sort ?? d.sort, desc: v.desc ?? d.desc, mode: v.mode ?? (l.kind === "trash" || l.kind === "search" || l.kind === "conflicts" ? "list" : "icon"), group, order, manual: !!own && !own.off };
}
export function sortsFor(z: Zones, l: Loc): SortKey[] {
  const path = l.kind === "folder" ? (folderPath(z, l) ?? l.path) : null;
  const state = l.kind === "zone" || l.kind === "group" ? ZONE_STATE[l.zone] : path !== null ? z.itemAt(path)?.state : undefined;
  const dated = state === "PROJECT" || (path !== null && inFolder(z, path).some((i) => i.due !== undefined));
  return [
    "name", "mtime", "ctime", "type",
    ...(dated ? (["lease"] as SortKey[]) : []), ...(state === "PROJECT" && l.kind === "zone" ? (["energy"] as SortKey[]) : []),
    ...(state === "RESOURCE" ? (["refs"] as SortKey[]) : []), ...(state === "ARCHIVE" ? (["archived"] as SortKey[]) : []),
  ];
}
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const kindRank = (i: Item): number => (i.folder ? 0 : i.md ? 1 : 2);
export function sortItems(z: Zones, items: Item[], sort: SortKey, desc: boolean): Item[] {
  const now = z.host.now();
  const num = (i: Item): number => {
    const o = i.obj;
    switch (sort) {
      case "mtime": return i.mtime || newest(z, i);
      case "ctime": return i.folder && o ? o.created_at : i.ctime || newest(z, i);
      case "lease": return dueOf({ key: i.key, item: i }) ?? Number.MAX_SAFE_INTEGER;
      case "energy": return o ? energyAt(o.energy, o.energy_at, now) : 0;
      case "refs": return o ? z.model.users(o.id).length : 0;
      case "archived": return o?.archived_at ?? 0;
      default: return 0;
    }
  };
  const key = new Map(items.map((i) => [i, num(i)]));
  const flip = desc ? -1 : 1;
  return [...items].sort((a, b) => {
    if (z.settings.foldersFirst && a.folder !== b.folder) return a.folder ? -1 : 1;
    if (sort === "name") return flip * names.compare(a.name, b.name) || (a.key < b.key ? -1 : 1);
    if (sort === "type") return flip * (kindRank(a) - kindRank(b) || names.compare(extname(a.path), extname(b.path))) || names.compare(a.name, b.name);
    return flip * ((key.get(a) ?? 0) - (key.get(b) ?? 0)) || names.compare(a.name, b.name) || (a.key < b.key ? -1 : 1);
  });
}
/** フォルダには日時が無いので、中のファイルの新しいものを使う */
function newest(z: Zones, i: Item): number {
  return i.folder ? (z.children.get(i.path) ?? []).reduce((m, f) => Math.max(m, f.mtime), 0) : i.mtime;
}
/** 手で並べるときの目印。登録したものは、名前を変えても変わらない識別子を使う */
export const orderId = (r: Row): string => (r.group ? r.group.value : (r.item?.obj?.id ?? r.item?.path ?? r.key));
/** 手で並べた順にする。まだ並べていないものは、元の順のまま最後に置く */
export function inOrder(z: Zones, l: Loc, rows: Row[], v = viewOf(z, l, rows.length)): Row[] {
  const ids = v.manual && v.order !== null ? z.settings.orders[v.order]?.ids : undefined;
  if (!ids?.length) return rows;
  const at = new Map(ids.map((id, i) => [id, i]));
  // 並べた後で登録されたものは、パスで残っている
  const rank = (r: Row): number => at.get(orderId(r)) ?? (r.item ? at.get(r.item.path) : undefined) ?? ids.length;
  return rows.map((r) => ({ r, n: rank(r) })).sort((a, b) => a.n - b.n).map((x) => x.r);
}
/** ツリーやホームで、フォルダを開いたときの中身 */
export const insideOf = (z: Zones, i: Item): Row[] => inOrder(z, locOf(i), sortItems(z, inFolder(z, i.path), "name", false).map(row));
/** moving を to の前か後ろへ動かした並び。変わらなければ null */
export function reordered(rows: Row[], moving: Set<string>, to: string, after: boolean): string[] | null {
  const all = rows.map(orderId);
  const i = all.indexOf(to);
  if (i < 0) return null;
  const stay = (l: string[]): string[] => l.filter((id) => !moving.has(id));
  const cut = i + (after ? 1 : 0);
  const out = [...stay(all.slice(0, cut)), ...all.filter((id) => moving.has(id)), ...stay(all.slice(cut))];
  return out.every((id, n) => id === all[n]) ? null : out;
}

// ---- グループ ----
function tagged(z: Zones, items: Item[]): Map<string, Item[]> {
  const out = new Map<string, Item[]>();
  const add = (i: Item, always: boolean): void => {
    const tags = z.tags(i);
    for (const t of tags.length ? tags : always ? [""] : []) out.set(t, [...(out.get(t) ?? []), i]);
  };
  for (const i of items) {
    add(i, true);
    // まだ届いていないフォルダはパスが空で、Vault 全体を指してしまう
    if (i.folder && !i.missing) for (const f of z.filesUnder(i.path)) {
      const m = extname(f.path) === "md" ? z.item(f) : null;
      if (m && live(m)) add(m, false);
    }
  }
  return out;
}
function grouped(z: Zones, zone: Zone, by: GroupBy): Map<string, Item[]> {
  const items = rootsByZone(z)[zone];
  if (by === "tag") return tagged(z, items);
  const out = new Map<string, Item[]>();
  for (const i of items) {
    const k = by === "area" ? (i.obj ? (z.model.area(i.obj.id)?.id ?? "") : "") : i.obj?.archived_at ? isoDay(i.obj.archived_at).slice(0, 7) : "";
    out.set(k, [...(out.get(k) ?? []), i]);
  }
  return out;
}
export function groupRows(z: Zones, zone: Zone, by: GroupBy): Row[] {
  return [...grouped(z, zone, by)].map(([value, l]) => ({
    key: `group:${by}:${value}`,
    group: { by, value, zone, count: l.length, label: by === "area" ? (z.model.get(value)?.title ?? "") : value },
  })).sort((a, b) => Number(!a.group.value) - Number(!b.group.value) || (by === "tag" ? b.group.count - a.group.count : by === "month" ? (a.group.value < b.group.value ? 1 : -1) : 0) || names.compare(a.group.label, b.group.label));
}

/** 場所の中身。無くなった場所なら null */
export const groupLoc = (g: NonNullable<Row["group"]>): Loc => ({ kind: "group", zone: g.zone, by: g.by, value: g.value });
/** ドラッグで動かすもの。まとまりは中の項目に置き換え、同じ項目は1つにする。ゾーンそのものは動かせない */
export function carried(z: Zones, rows: Row[]): Row[] {
  const out = new Map<string, Row>();
  for (const r of rows) {
    const inside = r.group ? (contents(z, groupLoc(r.group)) ?? []).flatMap((s) => s.rows) : [r];
    for (const x of inside) if (x.item && !out.has(x.item.key)) out.set(x.item.key, x);
  }
  return outermost([...out.values()]);
}
/** フォルダと一緒に選んだ中身は、フォルダについて動く。別々に動かすと、中身がフォルダから抜けてしまう */
export function outermost(rows: Row[]): Row[] {
  const dirs = rows.flatMap((r) => (r.item?.folder && !r.item.ref && !r.item.missing ? [r.item.path] : []));
  return rows.filter((r) => !r.item || r.item.ref || !dirs.some((d) => d !== r.item?.path && isInside(r.item?.path ?? "", d)));
}
export function contents(z: Zones, l: Loc, searched: Item[] = []): Section[] | null {
  const sorted = (items: Item[]): Row[] => {
    const v = viewOf(z, l, items.length);
    return inOrder(z, l, sortItems(z, items, v.sort, v.desc).map(row), v);
  };
  switch (l.kind) {
    case "zone": {
      const items = rootsByZone(z)[l.zone];
      const v = viewOf(z, l, items.length);
      return [{ rows: v.group === "folder" ? sorted(items) : inOrder(z, l, groupRows(z, l.zone, v.group), v) }];
    }
    case "group": return [{ rows: sorted(grouped(z, l.zone, l.by).get(l.value) ?? []) }];
    case "folder": {
      const path = folderPath(z, l);
      if (path === null) return null;
      const o = z.folderObj(path);
      const top = z.scope(path, true);
      const own: Section = { rows: sorted(inFolder(z, path)) };
      if (!o || top.at !== "top" || top.sub) return [own];
      const refs = references(z, o);
      const projects = governed(z, o);
      if (!refs.length && !projects.length) return [own];
      return [{ title: "section.contents", ...own }, ...(refs.length ? [{ title: "section.refs" as const, rows: refs.map(row) }] : []), ...(projects.length ? [{ title: "section.projects" as const, rows: projects.map(row) }] : [])];
    }
    case "review": {
      const unset = unsetProjects(z);
      const known = new Set(unset.map((o) => o.id));
      return ([
      { title: "section.stale", rows: staleProjects(z).map((o) => row(z.itemOf(o))) },
      { title: "section.unset", rows: unset.map((o) => row(z.itemOf(o))) },
      { title: "section.orphans", rows: orphans(z).filter((i) => !known.has(i.obj?.id ?? "")).map(row) },
      ] as Section[]).filter((s) => s.rows.length);
    }
    case "trash": return [{ rows: trashRoots(z).map((o) => row(z.itemOf(o))) }];
    case "search": return [{ rows: searched.map(row) }];
    case "conflicts": return [];
  }
}
// ---- ホームの枝 ----
/** ホームのゾーンに並べる行。順の置き場所は、同じまとめ方のウィンドウやツリーと共通 */
export function homeRows(z: Zones, zone: Zone, items: Item[]): { rows: Row[]; view: View } {
  const by = zone === "resources" ? "tag" : zone === "archives" ? "month" : "folder";
  const l: Loc = { kind: "zone", zone };
  const view = viewOf(z, l, items.length, by);
  const rows = by !== "folder" ? groupRows(z, zone, by) : sortItems(z, items, zone === "unsorted" ? "ctime" : zone === "projects" ? "lease" : "name", zone === "unsorted").map(row);
  return { rows: inOrder(z, l, rows, view), view };
}
export interface Branch { row: Row; depth: number; can: boolean; open: boolean }
const subfolders = (z: Zones, i: Item): Item[] => inFolder(z, i.path).filter((x) => x.folder);
/** ホームで、項目の下に枝として並べるもの。フォルダはサブフォルダだけ、まとまりは中の項目 */
function twigs(z: Zones, r: Row): Row[] {
  if (r.group) return (contents(z, groupLoc(r.group))?.[0]?.rows ?? []).map((x) => ({ ...x, key: `${r.key}/${x.key}` }));
  if (!r.item || !canOpen(r)) return [];
  return under(r, inOrder(z, locOf(r.item), sortItems(z, subfolders(z, r.item), "name", false).map(row)));
}
/** 開いている枝を、親のすぐ下に続けた一覧。told は利用者が開閉したもの。無ければ、unfold のとき最上位フォルダの直下だけを見せる */
export function branches(z: Zones, rows: Row[], told: (key: string) => boolean | undefined, unfold = true): Branch[] {
  const out: Branch[] = [];
  const walk = (l: Row[], depth: number): void => {
    for (const r of l) {
      const can = r.group ? r.group.count > 0 : canOpen(r) && !!r.item && subfolders(z, r.item).length > 0;
      const open = can && (told(r.key) ?? (unfold && !!r.item?.root));
      out.push({ row: r, depth, can, open });
      if (open) walk(twigs(z, r), depth + 1);
    }
  };
  walk(rows, 0);
  return out;
}
/** 上の階層。ホームが一番上 */
export function parentOf(z: Zones, l: Loc): Loc | null {
  if (l.kind === "group") return { kind: "zone", zone: l.zone };
  if (l.kind !== "folder") return null;
  const path = folderPath(z, l) ?? l.path;
  const at = z.scope(path, true);
  if (at.at === "top" && at.sub) {
    const up = path.slice(0, path.lastIndexOf("/"));
    const o = z.folderObj(up);
    return { kind: "folder", path: up, ...(o ? { id: o.id } : {}) };
  }
  return { kind: "zone", zone: STATE_ZONE[z.itemAt(path)?.state ?? "INBOX"] };
}
/** ツリーで開くべき祖先のパス（ゾーン、フォルダの順） */
export function ancestors(z: Zones, path: string): { zone: Zone; folders: string[] } | null {
  const it = z.itemAt(path);
  if (!it) return null;
  const folders: string[] = [];
  if (it.top) for (let p = path; p !== it.top && isInside(p, it.top); ) folders.unshift((p = p.slice(0, p.lastIndexOf("/"))));
  return { zone: STATE_ZONE[it.state], folders };
}

// ---- 印 ----
/** 進行中の Project か、サブフォルダに付けた期限 */
export const dueOf = (r: Row): number | null => (r.item?.root && r.item.obj?.state === "PROJECT" ? r.item.obj.lease_until : (r.item?.due ?? null));
export type Badge =
  | { kind: "left" | "overdue" | "projects" | "refs" | "items"; n: number }
  | { kind: "today" | "stale" | "missing" }
  | { kind: "archived"; at: number }
  | { kind: "ext"; text: string };
export function badges(z: Zones, i: Item): Badge[] {
  if (i.missing) return [{ kind: "missing" }];
  const o = i.obj;
  if (!i.folder && !i.md && !(i.root && i.obj && i.state !== "INBOX")) return [{ kind: "ext", text: extname(i.path) }];
  const now = z.host.now();
  // 狭い幅では両方は入らないので、期限があれば件数の代わりに残りの日数を出す
  if (!i.root) return !i.folder ? [] : i.due === undefined ? [{ kind: "items", n: inFolder(z, i.path).length }] : [leftBadge(i.due, now, now > i.due)];
  if (o?.state === "PROJECT") {
    const s = staleOf(z, o);
    const out: Badge[] = [];
    if (o.lease_until !== null) out.push(leftBadge(o.lease_until, now, s === "OVERDUE"));
    if (s === "QUIET") out.push({ kind: "stale" });
    return out;
  }
  if (o?.state === "AREA") return [{ kind: "projects", n: z.model.projectsOf(o.id).length }];
  if (o?.state === "RESOURCE") return [{ kind: "refs", n: z.model.users(o.id).length }];
  if (o?.state === "ARCHIVE" && o.archived_at !== null) return [{ kind: "archived", at: o.archived_at }];
  return [];
}
const startOfDay = (ms: number): number => new Date(ms).setHours(0, 0, 0, 0);
function leftBadge(due: number, now: number, over: boolean): Badge {
  const days = Math.round((startOfDay(due) - startOfDay(now)) / DAY);
  return over ? { kind: "overdue", n: Math.max(0, -days) } : days <= 0 ? { kind: "today" } : { kind: "left", n: days };
}

const EXT: Record<string, string> = { canvas: "layout-dashboard", base: "table", pdf: "file-text" };
const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "bmp"]);
export const isImage = (path: string): boolean => IMAGE.has(extname(path));
export function iconOf(i: Item): string {
  const o = i.obj;
  if (!i.folder && !i.md) return IMAGE.has(extname(i.path)) ? "image" : (EXT[extname(i.path)] ?? "file");
  if (o?.stub) return "file-archive";
  if (i.state === "ARCHIVE") return i.folder ? (i.root ? "folder-archive" : "folder") : "file-lock";
  if (!i.root) return i.folder ? "folder" : "file-text";
  if (!i.folder) return "file-text";
  return i.state === "PROJECT" ? "folder-kanban" : i.state === "AREA" ? "folder-cog" : i.state === "RESOURCE" ? "library" : "folder-dot";
}
export const ZONE_ICON: Record<Zone, string> = { projects: "folder-kanban", areas: "folder-cog", resources: "library", archives: "archive", unsorted: "inbox" };
export const GROUP_ICON: Record<GroupBy, string> = { tag: "tags", month: "calendar", area: "folder-cog" };
