import { idTime } from "./hlc";
import { REPLICATED, TRIGGERS } from "./schema";
import type { Db, Value } from "./sqlite";
import { addEnergy } from "./energy";
import { DAY, type Seen } from "./types";
import { blobHash, canonical, fromUtf8, hash, hashBlob, isHash, utf8 } from "./util";

export interface Checkpoint {
  kind: "folder-zones-checkpoint";
  v: 1;
  last: string;
  frontier: Seen;
  tables: Record<string, { cols: string[]; rows: (string | number | null)[][] }>;
}
export const EDIT_DAYS_KEPT = 70;
export const SEVERED_DAYS_KEPT = 90;

/** 複製される状態を決まった順序で書き出す（§4.5）。範囲の最後の操作の時刻だけを基準にする */
export function dump(db: Db, last: string, frontier: Seen): Checkpoint {
  const at = last ? idTime(last) : 0;
  const tables: Checkpoint["tables"] = {};
  for (const t of REPLICATED) {
    const cols = db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${t}') ORDER BY cid`).map((r) => r.name);
    let rows = db.all<Record<string, string | number | Uint8Array | null>>(`SELECT * FROM ${t}`).map((r) => cols.map((c): string | number | null => {
      const v = r[c] ?? null;
      return v instanceof Uint8Array ? blobHash(v) : v;
    }));
    if (t === "edit_days") rows = rows.filter((r) => Number(r[1]) > Math.floor(at / DAY) - EDIT_DAYS_KEPT);
    if (t === "severed_edges") rows = rows.filter((r) => idTime(String(r[0])) >= at - SEVERED_DAYS_KEPT * DAY);
    tables[t] = { cols, rows: rows.map((r) => [canonical(r), r] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1]) };
  }
  return { kind: "folder-zones-checkpoint", v: 1, last, frontier, tables };
}
export const digest = (db: Db, last: string): string => hash(canonical(dump(db, last, {})));
export const encodeCheckpoint = (c: Checkpoint): Uint8Array => utf8(canonical(c));

export function decodeCheckpoint(b: Uint8Array): Checkpoint | null {
  try {
    const c = JSON.parse(fromUtf8(b)) as Checkpoint;
    if (c.kind !== "folder-zones-checkpoint" || c.v !== 1 || typeof c.last !== "string" || !c.frontier || !c.tables) return null;
    return REPLICATED.every((t) => Array.isArray(c.tables[t]?.rows)) ? c : null;
  } catch {
    return null;
  }
}
/** トリガの無い DB に行を直接入れ、最後に不変条件をまとめて検査する。合わなければ例外 */
export function load(db: Db, c: Checkpoint): void {
  db.exec("PRAGMA foreign_keys=OFF; BEGIN; DELETE FROM meta;");
  for (const t of REPLICATED) {
    const src = c.tables[t];
    if (!src) continue;
    const known = new Set(db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${t}')`).map((r) => r.name));
    if (!src.cols.every((x) => known.has(x))) throw new Error("CHECKPOINT_COLUMNS");
    const sql = `INSERT INTO ${t}(${src.cols.join(",")}) VALUES (${src.cols.map(() => "?").join(",")})`;
    const blob = src.cols.map((x) => /_hash$/.test(x));
    for (const r of src.rows) db.run(sql, ...r.map((v, i): Value => (blob[i] && isHash(v) ? hashBlob(v) : v)));
  }
  db.exec("COMMIT; PRAGMA foreign_keys=ON;");
  const broken = checkInvariants(db);
  if (broken.length) throw new Error(`CHECKPOINT_INVALID ${broken[0]}`);
  rebuildActivity(db);
  db.exec(TRIGGERS);
}
/** E は日次の編集量から計算し直す（端末ローカルの派生値） */
function rebuildActivity(db: Db): void {
  db.run("DELETE FROM activity");
  const e = new Map<string, { energy: number; at: number }>();
  for (const c of db.all<{ obj_id: string; created_at: number }>("SELECT * FROM clocks")) e.set(c.obj_id, { energy: 0, at: c.created_at });
  for (const d of db.all<{ obj_id: string; day: number; amount: number }>("SELECT * FROM edit_days ORDER BY day")) {
    const x = e.get(d.obj_id);
    if (!x) continue;
    const at = d.day * DAY + DAY / 2;
    x.energy = addEnergy(x.energy, x.at, at, d.amount);
    x.at = Math.max(x.at, at);
  }
  for (const [id, x] of e) db.run("INSERT INTO activity VALUES (?,?,?)", id, x.energy, x.at);
}
/** §3.3 の、複数の行にまたがる不変条件。破れているものの説明を返す */
export function checkInvariants(db: Db): string[] {
  const rules: [string, string][] = [
    ["外部キー", "SELECT 1 FROM pragma_foreign_key_check"],
    ["MEMBER の所属が1つでない", "SELECT 1 FROM objects o WHERE state='MEMBER' AND purged_at IS NULL AND (SELECT count(*) FROM edges WHERE src_id=o.obj_id AND rel_type='PART_OF')<>1"],
    ["MEMBER か ARCHIVE 以外に所属がある", "SELECT 1 FROM edges e JOIN objects o ON o.obj_id=e.src_id WHERE e.rel_type='PART_OF' AND o.state NOT IN ('MEMBER','ARCHIVE')"],
    ["所属先が最上位フォルダでない", "SELECT 1 FROM edges e JOIN objects d ON d.obj_id=e.dst_id WHERE e.rel_type='PART_OF' AND (d.kind<>'FOLDER' OR d.state='MEMBER')"],
    ["凍結したフォルダに凍結していない配下がある", "SELECT 1 FROM edges e JOIN objects d ON d.obj_id=e.dst_id JOIN objects s ON s.obj_id=e.src_id WHERE e.rel_type='PART_OF' AND d.state='ARCHIVE' AND s.state<>'ARCHIVE' AND s.discarded_at IS NULL"],
    ["開いたスナップショットが現在の凍結と合わない", `SELECT 1 FROM objects o WHERE o.state='ARCHIVE' AND NOT EXISTS (SELECT 1 FROM archive_snapshots s
        WHERE s.obj_id=o.obj_id AND s.reopened_op IS NULL AND s.archived_from=o.archived_from AND s.archived_at=o.archived_at AND s.frozen_hash=o.frozen_hash)`],
    ["凍結していないのに開いたスナップショットがある", "SELECT 1 FROM archive_snapshots s JOIN objects o ON o.obj_id=s.obj_id WHERE s.reopened_op IS NULL AND o.state<>'ARCHIVE'"],
    ["統括の型", "SELECT 1 FROM edges e JOIN objects s ON s.obj_id=e.src_id JOIN objects d ON d.obj_id=e.dst_id WHERE e.rel_type='GOVERNED_BY' AND s.state<>'ARCHIVE' AND (s.state<>'PROJECT' OR d.state<>'AREA')"],
    ["PROJECT の期間", "SELECT 1 FROM objects o WHERE o.state='PROJECT' AND o.discarded_at IS NULL AND (SELECT count(*) FROM project_spells p WHERE p.obj_id=o.obj_id AND p.ended_at IS NULL)<>1"],
  ];
  return rules.filter(([, sql]) => db.get(`${sql} LIMIT 1`)).map(([name]) => name);
}
