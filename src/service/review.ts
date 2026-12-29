// 整理の画面（§8.3）とマージ（§7.2）
import { diff3Merge } from "node-diff3";
import { staleness, type Staleness } from "../core/model";
import { extname } from "../core/paths";
import { DAY, type Obj } from "../core/types";
import { fromUtf8, isBlank, utf8 } from "../core/util";
import { freeze, purge, replaceBody, snapshot } from "./archive";
import { create, reasonOf, trashRoots, type Outcome } from "./moves";
import type { Item, Zones } from "./zones";

export const staleOf = (z: Zones, o: Obj): Staleness => staleness(o, z.host.now(), { graceDays: z.settings.graceDays, threshold: z.settings.threshold });
export const staleProjects = (z: Zones): Obj[] => z.model.live().filter((o) => staleOf(z, o)).sort((a, b) => (a.lease_until ?? 0) - (b.lease_until ?? 0));
export const unsetProjects = (z: Zones): Obj[] => z.settings.unset.flatMap((id) => z.model.get(id) ?? []).filter((o) => o.state === "INBOX" && o.discarded_at === null && o.purged_at === null);
/** 30日以上未分類で、どのリンクの始点にも終点にもなっていないノート */
export function orphans(z: Zones): Item[] {
  const now = z.host.now();
  const old = z.model.live().filter((o) => o.state === "INBOX" && o.kind === "NOTE" && now - o.created_at > 30 * DAY && z.path(o.id));
  if (!old.length) return [];
  const linked = new Set<string>();
  for (const f of z.host.list()) {
    if (f.folder || extname(f.path) !== "md") continue;
    const l = z.host.links(f.path);
    if (l.length) linked.add(f.path);
    for (const x of l) if (x.path && x.path !== f.path) linked.add(x.path);
  }
  return old.filter((o) => !linked.has(z.path(o.id) ?? "") && !["DEPENDS_ON", "FORKED_FROM"].some((r) => z.model.sources(o.id, r as "DEPENDS_ON").length)).map((o) => z.itemOf(o));
}

// ---- 知識を抽出して解体 ----
export interface Section { title: string; text: string; log: boolean }
const LOG = [/^\s*(?:[-*]\s*)?\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/, /^\s*[-*]\s*\[[xX]\]/, /\b\d{1,2}:\d{2}\b/];
/** 見出しごとに区切り、作業記録らしい節に印を付ける */
export function sections(text: string): Section[] {
  const out: { title: string; lines: string[] }[] = [{ title: "", lines: [] }];
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^#{1,6}\s+(.*)$/.exec(line);
    if (h) out.push({ title: h[1]?.trim() ?? "", lines: [line] });
    else out[out.length - 1]?.lines.push(line);
  }
  return out.filter((s) => !isBlank(s.lines.join("").replace(/^#+/, ""))).map((s) => {
    const body = s.lines.slice(s.title ? 1 : 0).filter((l) => !isBlank(l));
    const hits = body.filter((l) => LOG.some((re) => re.test(l))).length;
    return { title: s.title, text: s.lines.join("\n"), log: body.length > 0 && hits / body.length >= 0.4 };
  });
}
/** 選んだ節を新しい Resource にしてから、残りを凍結する */
export async function refactor(z: Zones, project: Obj, title: string, chosen: string[], outcome: "DONE" | "DROPPED"): Promise<Outcome> {
  if (chosen.length) {
    const made = await create(z, { title, zone: "resources", body: `${chosen.join("\n").trim()}\n` });
    if (!made.ok) return made;
    const r = await z.issue([{ type: "LINK_ADD", obj: made.id, args: { dst: project.id, rel: "FORKED_FROM" } }]);
    const done = r.ok ? await freeze(z, project.id, outcome) : ({ ok: false, reason: reasonOf(r.rejection) } as Outcome);
    // 途中で止まったら、作ったノートを残さない。やり直すと二重になるため
    if (!done.ok) await made.undo?.();
    return done;
  }
  return freeze(z, project.id, outcome);
}

// ---- フォークの差分を元に戻す ----
export interface MergePlan { source: Obj; path: string; before: string; after: string; conflicts: number }
export async function planMerge(z: Zones, fork: Obj): Promise<MergePlan | { error: string }> {
  const source = z.model.targets(fork.id, "FORKED_FROM")[0];
  const base = z.model.forkBase(fork.id);
  const [mine, theirs] = [z.path(fork.id), source ? z.path(source.id) : null];
  if (!source || !base) return { error: "NO_FORK_BASE" };
  if (source.file !== null || fork.file !== null) return { error: "NO_FORK_BASE" };
  if (source.effective === "ARCHIVE") return { error: "FROZEN" };
  if (!mine || !theirs) return { error: "MISSING_FILE" };
  const m = await z.manifest(base);
  const old = m && (await z.cas.getContent(m.body));
  if (!old) return { error: "CAS_NOT_OK" };
  const lines = (b: Uint8Array): string[] => fromUtf8(b).split("\n");
  const [a, b] = [lines((await z.contentOf(mine)).body), lines((await z.contentOf(theirs)).body)];
  let conflicts = 0;
  const out = diff3Merge(a, lines(old), b, { excludeFalseConflicts: true }).flatMap((r) => {
    if (r.ok) return r.ok;
    conflicts++;
    return [`<<<<<<< ${fork.title}`, ...(r.conflict?.a ?? []), "=======", ...(r.conflict?.b ?? []), `>>>>>>> ${source.title}`];
  });
  return { source, path: theirs, before: b.join("\n"), after: out.join("\n"), conflicts };
}
export async function applyMerge(z: Zones, fork: Obj, p: MergePlan, text: string): Promise<Outcome> {
  const now = fromUtf8((await z.contentOf(p.path)).body);
  if (now !== p.before) return { ok: false, reason: { code: "CHANGED_MEANWHILE" } };
  const mine = z.path(fork.id);
  if (!mine) return { ok: false, reason: { code: "MISSING_FILE" } };
  // 次の共通祖先は、戻した時点のフォークの版。元の側の版にすると、フォークがまだ取り込んでいない変更を、
  // 次のマージが「フォークが消したもの」と読んで元に戻してしまう
  const s = await snapshot(z, fork.id, mine);
  await replaceBody(z, p.path, utf8(text));
  const r = await z.engine.issue([{ type: "MERGE_BACK", obj: fork.id, args: { base: s.hash } }]);
  return r.ok ? { ok: true } : { ok: false, reason: reasonOf(r.rejection) };
}
/** 設定で有効にしたときだけ、捨ててから一定日数が過ぎたものを完全に削除する */
export async function autoPurge(z: Zones): Promise<number> {
  const days = z.settings.autoPurgeDays;
  if (!days) return 0;
  let n = 0;
  for (const o of trashRoots(z)) if (o.purged_at === null && o.discarded_at !== null && z.host.now() - o.discarded_at > days * DAY && (await purge(z, o, false)).ok) n++;
  return n;
}
