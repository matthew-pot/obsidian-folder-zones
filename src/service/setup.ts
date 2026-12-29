// 既にある Vault の取り込み（§10.1）。既定ではファイルを動かさない
import { basename, dirname, extname } from "../core/paths";
import type { Zone } from "../core/types";
import { ensure, plan, run } from "./moves";
import type { Zones } from "./zones";

/** よくある親フォルダの名前。対応している言語の、単数と複数。「ファイル」とも読める語（archivos など）は入れない */
const WORDS: Partial<Record<Zone, string>> = {
  projects: "project projects プロジェクト 项目 專案 프로젝트 projekt projekte projet projets proyecto proyectos projeto projetos проект проекты проєкт проєкти",
  areas: "area areas エリア 領域 领域 영역 bereich bereiche domaine domaines área áreas область области сфера сферы області сфери",
  resources: "resource resources リソース 資料 资源 資源 자료 리소스 ressource ressourcen ressources recurso recursos ресурс ресурсы ресурси",
  archives: "archive archives アーカイブ 归档 封存 보관 아카이브 archiv archivo arquivo архив архивы архів архіви",
};
const TO_ZONE = new Map(Object.entries(WORDS).flatMap(([zone, words]) => words.split(" ").map((w) => [w.normalize("NFKC"), zone as Zone] as const)));
/** よくある親フォルダの名前から、中身のゾーンを推し量る。先頭の番号は読み飛ばす */
export const zoneFromName = (name: string): Zone | null => TO_ZONE.get(name.normalize("NFKC").trim().toLowerCase().replace(/^\d+[\s._-]*/, "")) ?? null;
export interface Row { path: string; folder: boolean; guess: Zone | null; zone: Zone; notes: number }
/** 透過フォルダにするとよさそうな、Vault 直下のフォルダ */
export const parentCandidates = (z: Zones): string[] =>
  z.host.list().filter((f) => f.folder && !f.path.includes("/") && zoneFromName(f.path) && z.scope(f.path, true).at !== "unmanaged").map((f) => f.path);
/** まだ登録していない最上位フォルダとばらのノート。何も変えない */
export function proposal(z: Zones): Row[] {
  z.scan();
  const out: Row[] = [];
  for (const f of z.host.list()) {
    const it = z.item(f);
    if (!it?.root || it.obj) continue;
    const parent = dirname(f.path);
    const guess = z.settings.transparent.includes(parent) ? zoneFromName(basename(parent)) : null;
    // ノート以外のファイルは、親フォルダからゾーンが分かるものだけを出す。ばらの画像などで一覧が埋まらないように
    if (!it.folder && !it.md && !guess) continue;
    out.push({ path: f.path, folder: f.folder, guess, zone: guess ?? "unsorted", notes: f.folder ? z.filesUnder(f.path).filter((x) => extname(x.path) === "md").length : 1 });
  }
  return out;
}
export interface LinkCount { resolved: number; broken: number }
export function countLinks(z: Zones): LinkCount {
  let resolved = 0;
  let broken = 0;
  for (const f of z.host.list()) if (!f.folder && extname(f.path) === "md") for (const l of z.host.links(f.path)) l.path ? resolved++ : broken++;
  return { resolved, broken };
}
export interface SetupResult { done: number; failed: { path: string; reason: string }[]; unset: string[]; before: LinkCount; after: LinkCount }
/** 1件ずつ確定する。途中で止まっても、登録済みのものは次の proposal に出ない */
export async function importAll(z: Zones, rows: Row[], onProgress: (done: number) => void = () => undefined, stop: () => boolean = () => false): Promise<SetupResult> {
  const out: SetupResult = { done: 0, failed: [], unset: [], before: countLinks(z), after: { resolved: 0, broken: 0 } };
  // 1件ごとに走査し直すと件数の二乗で遅くなる。登録は対応表をその場で直すので、最初と最後の走査で足りる
  z.scan();
  for (const r of rows) {
    if (stop()) break;
    const it = z.itemAt(r.path);
    // 画面を開いている間に消えたか、名前が変わった
    if (!it) {
      onProgress(++out.done);
      continue;
    }
    try {
      if (r.zone === "projects") {
        // 終了条件と期限は代わりに決めない。未分類に置いて、整理の画面に並べる
        const e = await ensure(z, it);
        if (e.ok) out.unset.push(e.id);
        else out.failed.push({ path: r.path, reason: e.reason.code });
      } else if (r.zone === "unsorted") {
        // 未登録のフォルダとノート以外のファイルは、分類するまでそのままにしておける
        if (it.md) {
          const e = await ensure(z, it);
          if (!e.ok) out.failed.push({ path: r.path, reason: e.reason.code });
        }
      } else {
        const p = await run(z, plan(z, it, { to: "zone", zone: r.zone }));
        if (!p.ok) out.failed.push({ path: r.path, reason: p.reason.code });
      }
    } catch (e) {
      out.failed.push({ path: r.path, reason: e instanceof Error ? e.message : "INVALID" });
    }
    onProgress(++out.done);
  }
  z.scan();
  out.after = countLinks(z);
  return out;
}
/** 透過フォルダの中身を、Vault の直下（か置き場）へ動かす */
export async function flatten(z: Zones, folder: string): Promise<{ moved: number; before: LinkCount; after: LinkCount }> {
  const before = countLinks(z);
  let moved = 0;
  z.scan();
  for (const f of [...(z.children.get(folder) ?? [])]) {
    if (z.scope(f.path, f.folder).at === "unmanaged" || z.settings.transparent.includes(f.path)) continue;
    await z.move(f.path, z.freshFor("", f.path, f.folder));
    moved++;
  }
  return { moved, before, after: countLinks(z) };
}
