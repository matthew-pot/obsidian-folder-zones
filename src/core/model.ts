import { energyAt } from "./energy";
import { fileOf, shownTitle } from "./files";
import type { Spell } from "./forecast";
import type { Db } from "./sqlite";
import { DAY, type Obj, type Rel, type State, type ZoneState } from "./types";
import { blobHash } from "./util";

export interface SnapshotRow { op: string; obj: string; from: State; at: number; hash: string; outcome: string | null; erased: string | null; reopened: string | null }
interface Raw {
  obj_id: string; kind: Obj["kind"]; title: string; state: State; archived_from: string | null; lease_until: number | null;
  exit_criteria: string | null; next_step: string | null; prev_container: string | null; archived_at: number | null; frozen_hash: Uint8Array | null;
  hydration: string; last_op: string; discarded_at: number | null; discarded_op: string | null; purged_at: number | null;
  energy: number; energy_at: number; created_at: number; grace_from: number;
}

/** DB の状態を画面で引きやすい形にした写し。変わったオブジェクトだけを読み直す */
export class Model {
  readonly objs = new Map<string, Obj>();
  private readonly out = new Map<string, { dst: string; rel: Rel }[]>();
  private readonly in = new Map<string, { src: string; rel: Rel }[]>();
  constructor(private db: () => Db) {}

  refresh(ids: Iterable<string> | null): void {
    const sql = `SELECT o.*, a.energy, a.energy_at, c.created_at, c.grace_from FROM objects o
      LEFT JOIN activity a ON a.obj_id=o.obj_id LEFT JOIN clocks c ON c.obj_id=o.obj_id`;
    const db = this.db();
    const put = (r: Raw): void => {
      this.objs.set(r.obj_id, {
        id: r.obj_id, kind: r.kind, title: shownTitle(r.title), file: r.kind === "NOTE" ? fileOf(r.title) : null, state: r.state, effective: "INBOX", container: null, archived_from: r.archived_from,
        lease_until: r.lease_until, exit_criteria: r.exit_criteria, next_step: r.next_step, prev_container: r.prev_container, archived_at: r.archived_at,
        frozen_hash: r.frozen_hash ? blobHash(r.frozen_hash) : null, stub: r.hydration === "STUB", last_op: r.last_op, discarded_at: r.discarded_at,
        discarded_op: r.discarded_op, purged_at: r.purged_at, energy: r.energy ?? 0, energy_at: r.energy_at ?? 0, created_at: r.created_at ?? 0, grace_from: r.grace_from ?? 0,
      });
    };
    if (ids === null) {
      this.objs.clear();
      this.out.clear();
      db.all<Raw>(sql).forEach(put);
      for (const e of db.all<{ src_id: string; dst_id: string; rel_type: Rel }>("SELECT src_id,dst_id,rel_type FROM edges ORDER BY src_id,dst_id")) push(this.out, e.src_id, { dst: e.dst_id, rel: e.rel_type });
    } else {
      for (const id of ids) {
        const r = db.get<Raw>(`${sql} WHERE o.obj_id=?`, id);
        if (r) put(r);
        else this.objs.delete(id);
        this.out.set(id, db.all<{ dst: string; rel: Rel }>("SELECT dst_id AS dst, rel_type AS rel FROM edges WHERE src_id=? ORDER BY dst_id", id));
      }
    }
    this.in.clear();
    for (const [src, l] of this.out) for (const e of l) push(this.in, e.dst, { src, rel: e.rel });
    for (const o of this.objs.values()) o.container = this.out.get(o.id)?.find((e) => e.rel === "PART_OF")?.dst ?? null;
    for (const o of this.objs.values()) o.effective = (o.state === "MEMBER" ? (this.objs.get(o.container ?? "")?.state ?? "INBOX") : o.state) as ZoneState;
  }
  get(id: string | null | undefined): Obj | undefined {
    return id ? this.objs.get(id) : undefined;
  }
  live(): Obj[] {
    return [...this.objs.values()].filter((o) => o.discarded_at === null && o.purged_at === null);
  }
  targets(id: string, rel: Rel): Obj[] {
    return (this.out.get(id) ?? []).filter((e) => e.rel === rel).flatMap((e) => this.get(e.dst) ?? []);
  }
  sources(id: string, rel: Rel): Obj[] {
    return (this.in.get(id) ?? []).filter((e) => e.rel === rel).flatMap((e) => this.get(e.src) ?? []);
  }
  members(folder: string, withDiscarded = false): Obj[] {
    return this.sources(folder, "PART_OF").filter((o) => o.purged_at === null && (withDiscarded || o.discarded_at === null));
  }
  area(id: string): Obj | undefined {
    return this.targets(id, "GOVERNED_BY")[0];
  }
  projectsOf(area: string): Obj[] {
    return this.sources(area, "GOVERNED_BY").filter((o) => o.state === "PROJECT" && o.discarded_at === null);
  }
  /** 参照している、ARCHIVE でも廃棄中でもない利用者（ref: N） */
  users(id: string): Obj[] {
    return this.sources(id, "DEPENDS_ON").filter((o) => o.effective !== "ARCHIVE" && o.discarded_at === null);
  }
  /** 逆向きにたどって影響を受けるすべて（§7.2） */
  impact(id: string): Obj[] {
    const seen = new Set<string>([id]);
    const queue = [id];
    const out: Obj[] = [];
    for (let cur = queue.shift(); cur; cur = queue.shift()) {
      const self = this.get(cur);
      for (const u of [...this.users(cur), ...(self?.container ? this.users(self.container) : [])]) {
        if (seen.has(u.id)) continue;
        seen.add(u.id);
        out.push(u);
        queue.push(u.id);
      }
    }
    return out;
  }
  snapshots(obj?: string): SnapshotRow[] {
    const sql = "SELECT snap_op AS op,obj_id AS obj,archived_from AS \"from\",archived_at AS at,frozen_hash AS h,outcome,erased_op AS erased,reopened_op AS reopened FROM archive_snapshots";
    const rows = obj ? this.db().all<SnapshotRow & { h: Uint8Array }>(`${sql} WHERE obj_id=? ORDER BY archived_at DESC, snap_op DESC`, obj) : this.db().all<SnapshotRow & { h: Uint8Array }>(sql);
    return rows.map((r) => ({ op: r.op, obj: r.obj, from: r.from, at: r.at, hash: blobHash(r.h), outcome: r.outcome, erased: r.erased, reopened: r.reopened }));
  }
  /** 凍結の操作のピン留め。配下の行（op/配下）からも引ける */
  pins(snapOp: string): { target: string; hash: string; via: string; depth: number }[] {
    return this.db().all<{ target_id: string; target_hash: Uint8Array; via: string; depth: number }>("SELECT * FROM pins WHERE snap_op=?", snapOp.split("/")[0] ?? "")
      .map((p) => ({ target: p.target_id, hash: blobHash(p.target_hash), via: p.via, depth: p.depth }));
  }
  /** CAS の内容を指しているすべてのマニフェスト（§6.4 の根） */
  manifests(exceptSnapshotsOf?: Set<string>): string[] {
    const out = new Set<string>();
    const db = this.db();
    for (const r of db.all<{ obj_id: string; h: Uint8Array }>("SELECT obj_id, frozen_hash AS h FROM archive_snapshots WHERE erased_op IS NULL")) if (!exceptSnapshotsOf?.has(r.obj_id)) out.add(blobHash(r.h));
    for (const r of db.all<{ h: Uint8Array }>("SELECT p.target_hash AS h FROM pins p JOIN archive_snapshots s ON s.snap_op=p.snap_op WHERE s.erased_op IS NULL")) out.add(blobHash(r.h));
    for (const r of db.all<{ fork_id: string; h: Uint8Array }>("SELECT fork_id, base_hash AS h FROM fork_bases")) if (!exceptSnapshotsOf?.has(r.fork_id)) out.add(blobHash(r.h));
    return [...out].sort();
  }
  forkBase(id: string): string | null {
    const r = this.db().get<{ h: Uint8Array }>("SELECT base_hash AS h FROM fork_bases WHERE fork_id=?", id);
    return r ? blobHash(r.h) : null;
  }
  /** 似た Project の実績。統括 Area の完了が少なければ全体を使う（§8.2） */
  spells(now: number, area?: string): Spell[] {
    const rows = this.db().all<{ obj_id: string; started_at: number; ended_at: number | null; ended_by: Spell["end"] }>("SELECT * FROM project_spells");
    const as = (r: (typeof rows)[number]): Spell => ({ days: Math.max(0, ((r.ended_at ?? now) - r.started_at) / DAY), end: r.ended_by });
    if (area) {
      const same = rows.filter((r) => this.area(r.obj_id)?.id === area).map(as);
      if (same.filter((s) => s.end === "DONE").length >= 5) return same;
    }
    return rows.map(as);
  }
  /** 同時進行数 L、月あたりに終わった数 λ、平均日数 W */
  flow(now: number): { L: number; lambda: number; W: number | null } {
    const rows = this.db().all<{ started_at: number; ended_at: number | null }>("SELECT * FROM project_spells");
    const ended = rows.filter((r) => r.ended_at !== null && now - r.ended_at < 180 * DAY);
    const first = Math.min(now, ...rows.map((r) => r.started_at));
    const months = Math.min(6, Math.max(1, (now - first) / (30 * DAY)));
    return {
      L: rows.filter((r) => r.ended_at === null).length,
      lambda: ended.length / months,
      W: ended.length ? ended.reduce((s, r) => s + ((r.ended_at ?? 0) - r.started_at) / DAY, 0) / ended.length : null,
    };
  }
}
export interface StaleRule { graceDays: number; threshold: number }
export type Staleness = "OVERDUE" | "QUIET" | null;
export function staleness(o: Obj, now: number, r: StaleRule): Staleness {
  if (o.state !== "PROJECT" || o.discarded_at !== null) return null;
  if (o.lease_until !== null && now > o.lease_until) return "OVERDUE";
  return now - o.grace_from > r.graceDays * DAY && energyAt(o.energy, o.energy_at, now) < r.threshold ? "QUIET" : null;
}
function push<T>(m: Map<string, T[]>, k: string, v: T): void {
  const l = m.get(k);
  if (l) l.push(v);
  else m.set(k, [v]);
}
