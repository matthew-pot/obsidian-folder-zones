// frontmatter 投影（§5）。DB の状態を source、folderzones_* を view とするレンズ
import type { Draft } from "./engine";
import type { Model } from "./model";
import { listOf, PREFIX, type Fm } from "./note";
import type { Obj, OpenState, State } from "./types";
import { isBlank } from "./util";

export const K = {
  id: `${PREFIX}id`, state: `${PREFIX}state`, title: `${PREFIX}title`, lease: `${PREFIX}lease_until`, exit: `${PREFIX}exit_criteria`,
  area: `${PREFIX}area`, depends: `${PREFIX}depends_on`, rev: `${PREFIX}rev`, kind: `${PREFIX}kind`, discarded: `${PREFIX}discarded_at`,
  body: `${PREFIX}body`, links: `${PREFIX}links`,
} as const;
/** 投影が受け持つキー */
const OWNED = [K.id, K.state, K.title, K.lease, K.exit, K.area, K.depends, K.rev, K.kind, K.discarded, K.body, K.links];

export function isoLocal(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2): string => String(Math.abs(n)).padStart(w, "0");
  const off = -d.getTimezoneOffset();
  return `${p(d.getFullYear(), 4)}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off < 0 ? "-" : "+"}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
}
/** 日付だけなら、その日の終わり（端末の時間帯） */
export function parseLease(v: unknown): number | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : Math.floor(v.getTime() / 1000) * 1000;
  if (typeof v !== "string") return null;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (day) return endOfDay(new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])));
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v.trim())) return null;
  const t = Date.parse(v.trim());
  return Number.isNaN(t) ? null : Math.floor(t / 1000) * 1000;
}
export const endOfDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59).getTime();

export interface LinkCodec {
  /** オブジェクトを指すリンク。ファイルが無ければ null */
  toLink(id: string): string | null;
  fromLink(link: string): string | null;
}
export interface StubInfo { body: string; links: string[] }

export function project(o: Obj, m: Model, c: LinkCodec, stub?: StubInfo): Fm {
  const out: Fm = { [K.id]: o.id };
  if (o.kind === "FOLDER") out[K.kind] = "folder";
  out[K.state] = o.state;
  out[K.title] = o.title;
  if (o.state === "PROJECT") {
    if (o.lease_until !== null) out[K.lease] = isoLocal(o.lease_until);
    if (o.exit_criteria !== null) out[K.exit] = o.exit_criteria;
  }
  const links = (l: Obj[]): string[] => l.filter((x) => x.discarded_at === null).flatMap((x) => c.toLink(x.id) ?? []).sort();
  const area = links(m.targets(o.id, "GOVERNED_BY"))[0];
  if (area) out[K.area] = area;
  const deps = links(m.targets(o.id, "DEPENDS_ON"));
  if (deps.length) out[K.depends] = deps;
  if (o.discarded_at !== null) out[K.discarded] = isoLocal(o.discarded_at);
  if (stub) {
    out[K.body] = stub.body;
    if (stub.links.length) out[K.links] = stub.links;
  }
  out[K.rev] = o.last_op;
  return out;
}
/** 同じ時刻を指すなら、今の書き方を残す。時間帯の違う端末どうしで書き直し合わないように */
export function keepTimes(view: Fm, cur: Fm): Fm {
  const out = { ...view };
  for (const k of [K.lease, K.discarded]) {
    const v = cur[k];
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(v) && out[k] !== undefined && parseLease(v) === parseLease(out[k])) out[k] = v;
  }
  return out;
}
/** 触れてよいキーだけを書き換える。aliases は、ファイル名と違うタイトルだけを足す。title が null なら aliases に触れない */
export function writeInto(fm: Fm, view: Fm, title: { now: string; before?: string; stem: string } | null): void {
  for (const k of OWNED) {
    if (view[k] === undefined) delete fm[k];
    else fm[k] = view[k];
  }
  if (!title) return;
  // 数など、文字列でない別名も残す
  const raw = fm.aliases;
  const had: unknown[] = Array.isArray(raw) ? raw : raw === undefined || raw === null || raw === "" ? [] : [raw];
  const before = title.before ?? "";
  let next = title.before !== undefined && before !== title.now ? had.filter((a) => a !== before) : had;
  if (title.now !== title.stem && !next.some((a) => String(a) === title.now)) next = [title.now, ...next];
  if (next.length) {
    if (next.length !== had.length || next.some((a, i) => a !== had[i]) || !Array.isArray(raw)) fm.aliases = next;
  } else if (had.length) delete fm.aliases;
}
/** 比較のための正規形 */
interface View { state: string; title: string; lease: number | null; exit: string | null; area: string | null; depends: string[]; discarded: boolean; kind: string; broken: boolean }
export function readView(fm: Fm, c: LinkCodec): View {
  const id = (v: unknown): string | null => (typeof v === "string" ? c.fromLink(v) : null);
  const text = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);
  const state = (text(fm[K.state]) ?? "").trim().toUpperCase();
  const raw = [...listOf(fm[K.area]), ...listOf(fm[K.depends])];
  return {
    state,
    broken: raw.some((l) => id(l) === null),
    title: text(fm[K.title]) ?? "",
    lease: state === "PROJECT" ? parseLease(fm[K.lease]) : null,
    exit: state === "PROJECT" ? text(fm[K.exit]) : null,
    area: id(listOf(fm[K.area])[0]),
    depends: listOf(fm[K.depends]).flatMap((l) => id(l) ?? []).sort(),
    discarded: fm[K.discarded] !== undefined && fm[K.discarded] !== null,
    kind: fm[K.kind] === "folder" ? "folder" : "",
  };
}
export const sameView = (a: Fm, b: Fm, c: LinkCodec): boolean => JSON.stringify(readView(a, c)) === JSON.stringify(readView(b, c));

export type PutResult = { kind: "same" } | { kind: "ops"; drafts: Draft[] } | { kind: "refuse"; reason: string };
const OPEN: State[] = ["INBOX", "PROJECT", "AREA", "RESOURCE"];

/** 手動編集を操作の提案に直す（§5.3）。受理できない値なら理由を返す */
export function put(o: Obj, fm: Fm, current: Fm, c: LinkCodec): PutResult {
  const v = readView(fm, c);
  const w = readView(current, c);
  if (JSON.stringify(v) === JSON.stringify(w)) return { kind: "same" };
  const refuse = (reason: string): PutResult => ({ kind: "refuse", reason });
  if (o.discarded_at !== null || v.discarded !== w.discarded) return refuse("EDIT_IN_TRASH");
  if (o.state === "ARCHIVE") return refuse("FROZEN");
  if (v.kind !== w.kind) return refuse("EDIT_KIND");
  // 解決できないリンクを「関係を外した」と読み違えない
  if (v.broken) return refuse("BAD_LINK");
  const drafts: Draft[] = [];
  if (isBlank(v.title)) return refuse("BLANK_TITLE");
  if (v.state !== w.state) {
    if (o.state === "MEMBER" || v.state === "MEMBER") return refuse("EDIT_MEMBER");
    if (v.state === "ARCHIVE") return refuse("EDIT_FREEZE");
    if (!OPEN.includes(v.state as State)) return refuse("EDIT_STATE");
  }
  if (v.state === "PROJECT") {
    if (isBlank(v.exit)) return refuse("BLANK_EXIT");
    if (v.lease === null) return refuse("BAD_LEASE");
  }
  const attrs = v.state === "PROJECT" ? { ...(v.lease !== w.lease ? { lease_until: v.lease } : {}), ...(v.exit !== w.exit ? { exit_criteria: v.exit } : {}) } : {};
  // 関係を先に外し、状態を変えてから足す。型の検査に余計に掛からない順
  const drop = w.depends.filter((x) => !v.depends.includes(x));
  for (const dst of drop) drafts.push({ type: "LINK_REMOVE", obj: o.id, args: { dst, rel: "DEPENDS_ON" } });
  if (w.area && v.area !== w.area) drafts.push({ type: "LINK_REMOVE", obj: o.id, args: { dst: w.area, rel: "GOVERNED_BY" } });
  if (v.state !== w.state) drafts.push({ type: "TRANSITION", obj: o.id, args: { to: v.state as OpenState, ...attrs } });
  if (v.title !== w.title || (v.state === w.state && Object.keys(attrs).length)) {
    drafts.push({ type: "SET_ATTR", obj: o.id, args: { ...(v.title !== w.title ? { title: v.title } : {}), ...(v.state === w.state ? attrs : {}) } });
  }
  if (v.area && v.area !== w.area) drafts.push({ type: "LINK_ADD", obj: o.id, args: { dst: v.area, rel: "GOVERNED_BY" } });
  for (const dst of v.depends.filter((x) => !w.depends.includes(x))) drafts.push({ type: "LINK_ADD", obj: o.id, args: { dst, rel: "DEPENDS_ON" } });
  return drafts.length ? { kind: "ops", drafts } : { kind: "same" };
}
