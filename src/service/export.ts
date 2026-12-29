import type { Manifest } from "../core/cas";
import { idDev, idTime } from "../core/hlc";
import { PREFIX, splitNote } from "../core/note";
import { K } from "../core/projection";
import { basename, dirname, extname, isInside, join, slugify, stem, uniquePath } from "../core/paths";
import { STATE_ZONE, type Zone } from "../core/types";
import { fromUtf8, utf8 } from "../core/util";
import { rehydrate } from "./archive";
import { joinNote } from "./moves";
import type { Zones } from "./zones";

const DIRS: Record<Zone, string> = { projects: "1_Projects", areas: "2_Areas", resources: "3_Resources", archives: "4_Archives", unsorted: "0_Unsorted" };
export interface ExportResult { folder: string; files: number; missing: string[] }

/** ゾーンごとのフォルダに写しを作る（§10.2）。元のファイルには触れない */
export async function exportAll(z: Zones, prov = false, onProgress: (done: number, total: number) => void = () => undefined): Promise<ExportResult> {
  z.scan();
  const d = new Date(z.host.now());
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const root = uniquePath("", `Zones-export-${day}`, "", (p) => z.host.list().some((f) => f.path.toLowerCase() === p));
  z.settings.unmanaged = [...z.settings.unmanaged, root];
  const taken = new Set<string>();
  const to = new Map<string, string>();
  for (const f of z.host.list()) {
    const it = z.item(f);
    if (!it?.root || (it.obj && it.obj.discarded_at !== null)) continue;
    const ext = f.folder ? "" : extname(f.path);
    const dest = uniquePath(DIRS[STATE_ZONE[it.state]], slugify(f.folder ? basename(f.path) : stem(f.path)), ext, (p) => taken.has(p));
    taken.add(dest.toLowerCase());
    if (!f.folder) to.set(f.path, dest);
    else for (const x of z.filesUnder(f.path)) {
      const o = z.objAt(x.path);
      if (!o || o.discarded_at === null) to.set(x.path, dest + x.path.slice(f.path.length));
    }
  }
  const missing: string[] = [];
  let n = 0;
  await z.host.mkdir(root);
  for (const [from, dest] of to) {
    if (extname(from) === "md") {
      const o = z.objAt(from);
      let { fm, body } = await z.contentOf(from);
      if (o?.stub && o.frozen_hash) {
        const m = await z.manifest(o.frozen_hash);
        const text = m && (await z.cas.getContent(m.body));
        if (!m || !text) {
          missing.push(from);
          continue;
        }
        fm = m.fm;
        body = text;
      }
      await z.host.write(join(root, dest), joinNote(z, fm, utf8(relink(z, fromUtf8(body), from, dest, to))));
    } else await z.host.write(join(root, dest), await z.host.read(from));
    onProgress(++n, to.size);
  }
  if (prov) await z.host.write(join(root, "provenance.json"), utf8(JSON.stringify(provenance(z), null, 1)));
  return { folder: root, files: n, missing };
}
/** 書き出し先の中で解決できるように、リンク先のパスだけを書き換える */
export function relink(z: Zones, text: string, from: string, dest: string, to: Map<string, string>): string {
  return text
    .replace(/(!?\[\[)([^\]|#^\n]+)/g, (all, open: string, link: string) => {
      const t = z.host.resolve(link.trim(), from);
      const moved = t && to.get(t);
      return moved ? open + moved.replace(/\.md$/, "") : all;
    })
    .replace(/(\]\()(<[^>\n]+>|[^)\s]+)(?=[)\s])/g, (all, open: string, raw: string) => {
      if (/^<?[a-z][a-z0-9+.-]*:/i.test(raw)) return all;
      const [path = "", ...anchor] = raw.replace(/^<|>$/g, "").split("#");
      let plain = path;
      try {
        plain = decodeURIComponent(path);
      } catch {
        // % をそのまま含む名前
      }
      const t = plain ? z.host.resolve(plain.replace(/^\.\//, ""), from) : null;
      const moved = t && to.get(t);
      if (!moved) return all;
      const up = dirname(dest).split("/").map(() => "..").join("/");
      return `${open}${encodeURI(`${up}/${moved}`)}${anchor.length ? `#${anchor.join("#")}` : ""}`;
    });
}
/** W3C PROV-JSON の形で、凍結の来歴を書く */
export function provenance(z: Zones): Record<string, unknown> {
  const e = (h: string): string => `fz:${h.slice(3)}`;
  const entity: Record<string, unknown> = {};
  const activity: Record<string, unknown> = {};
  const agent: Record<string, unknown> = {};
  const wasGeneratedBy: Record<string, unknown> = {};
  const wasAssociatedWith: Record<string, unknown> = {};
  const used: Record<string, unknown> = {};
  let n = 0;
  for (const s of z.model.snapshots()) {
    if (s.erased) continue;
    const op = s.op.split("/")[0] ?? "";
    const act = `fz:freeze-${op}`;
    const dev = `fz:${idDev(op)}`;
    entity[e(s.hash)] = { "prov:label": z.model.get(s.obj)?.title ?? "", "fz:object": s.obj };
    wasGeneratedBy[`_:g${++n}`] = { "prov:entity": e(s.hash), "prov:activity": act };
    if (activity[act]) continue;
    const at = new Date(idTime(op)).toISOString();
    activity[act] = { "prov:startTime": at, "prov:endTime": at, "prov:type": "freeze" };
    agent[dev] = { "prov:type": "prov:SoftwareAgent" };
    wasAssociatedWith[`_:a${++n}`] = { "prov:activity": act, "prov:agent": dev };
    for (const p of z.model.pins(op)) {
      entity[e(p.hash)] ??= { "prov:label": z.model.get(p.target)?.title ?? "", "fz:object": p.target };
      used[`_:u${++n}`] = { "prov:activity": act, "prov:entity": e(p.hash) };
    }
  }
  return { prefix: { fz: "urn:folder-zones:", prov: "http://www.w3.org/ns/prov#" }, entity, activity, agent, wasGeneratedBy, wasAssociatedWith, used };
}

export const notesWithKeys = (z: Zones): string[] =>
  z.host.list().filter((f) => !f.folder && extname(f.path) === "md" && Object.keys(z.host.fm(f.path) ?? {}).some((k) => k.startsWith(PREFIX))).map((f) => f.path);
/** プラグインのキーをすべて消す。本文の無いファイルを残さないよう、先に本文を戻す */
export async function stripKeys(z: Zones, onProgress: (done: number) => void = () => undefined): Promise<{ ok: true; count: number } | { ok: false; reason: string }> {
  for (const o of z.model.live()) {
    if (!o.stub || o.archived_from === "MEMBER") continue;
    const r = await rehydrate(z, o);
    if (!r.ok) return { ok: false, reason: r.reason.code };
  }
  for (const p of notesWithKeys(z)) {
    const n = splitNote(await z.host.read(p));
    if (n.yaml === null || z.host.parseYaml(n.yaml)?.[`${PREFIX}body`] === undefined) continue;
    // ゴミ箱にあるものは操作で戻せないので、ここで中身だけを書き戻す
    const o = z.objAt(p);
    const m = o?.discarded_at != null && o.frozen_hash ? await z.manifest(o.frozen_hash) : null;
    const text = m && (await z.cas.getContent(m.body));
    if (!o || !m || !text) return { ok: false, reason: "CAS_NOT_OK" };
    await z.host.write(p, joinNote(z, { ...m.fm, [K.id]: o.id }, text));
  }
  z.scan();
  // 止めている間にもう一度消しても、前に消した分の対応を失わない
  z.settings.stripped = { ...z.settings.stripped, ...Object.fromEntries(z.paths) };
  z.settings.paused = true;
  let count = 0;
  for (const p of notesWithKeys(z)) {
    await z.host.editFm(p, (fm) => {
      for (const k of Object.keys(fm)) if (k.startsWith(PREFIX)) delete fm[k];
    });
    onProgress(++count);
  }
  z.scan();
  return { ok: true, count };
}
/** 止めたところから続ける。同じ場所に残っているファイルに、消したキーを書き戻す */
export async function resume(z: Zones): Promise<void> {
  z.busy++;
  try {
    z.scan();
    const back: string[] = [];
    for (const [id, path] of Object.entries(z.settings.stripped)) {
      if (!z.model.get(id) || z.path(id) || z.ids.has(path) || !z.host.entry(path)) continue;
      z.locate(id, path);
      back.push(id);
    }
    await z.projectAll(back);
    z.settings.stripped = {};
    z.settings.paused = false;
    z.scan();
  } finally {
    z.busy--;
  }
}
export type { Manifest };
export { isInside };
