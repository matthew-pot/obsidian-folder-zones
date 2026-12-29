// 操作の適用（§4.3）。読んでよいのは操作の中身と複製される表だけ（§3.4）。
// 現在時刻・ファイル・端末ローカルの値は、引数にも渡さない。
import { idTime } from "./hlc";
import { addEnergy } from "./energy";
import { Db, type Row, type Value } from "./sqlite";
import { DAY, RULES, type Op, type OpArgs, type OpOf, type OpType, type OpenState, type ProjectAttrs, type Rel, type State } from "./types";
import { hashBlob, isBlank, isHash } from "./util";

export class Rejection extends Error {
  constructor(readonly reason: string, readonly detail = "") {
    super(reason);
  }
}
/** 自分の知らない規則に出会った。棄却せず、その手前で止まる（§4.7） */
export class NeedsUpdate extends Error {}

interface ObjRow {
  obj_id: string; kind: "NOTE" | "FOLDER"; title: string; state: State; archived_from: State | null;
  lease_until: number | null; exit_criteria: string | null; next_step: string | null; hydration: string;
  discarded_at: number | null; discarded_op: string | null; purged_at: number | null; archived_at: number | null;
}
interface EdgeRow { src_id: string; dst_id: string; rel_type: Rel; created_op: string }

/** 競合受信箱に出さない棄却（2台が同じことをしただけで、利用者が判断すべきことが無い） */
export const QUIET = new Set(["EXISTS", "EDIT_DISCARDED", "ALREADY_PURGED", "EDGE_EXISTS", "ALREADY_RETIRED"]);
export const UNDO_WINDOW = 90 * DAY;

const TRANSITIONS: Partial<Record<State, OpenState[]>> = {
  INBOX: ["PROJECT", "AREA", "RESOURCE"],
  PROJECT: ["AREA", "RESOURCE", "INBOX"],
  AREA: ["PROJECT", "RESOURCE", "INBOX"],
  RESOURCE: ["PROJECT", "AREA", "INBOX"],
};

export class Reducer {
  /** 前回の取り出しから変わったオブジェクト */
  readonly changed = new Set<string>();
  constructor(readonly db: Db) {}

  rules(): number {
    return Number(this.db.get<{ value: string }>("SELECT value FROM meta WHERE key='rules'")?.value ?? 1);
  }

  /** 1つの操作を適用する。棄却なら理由を返す */
  apply(op: Op, cuts: ReadonlyMap<string, number>): Rejection | null {
    if (this.rules() > RULES) throw new NeedsUpdate();
    if (op.type === "UPGRADE_RULES" && op.args.to > RULES) throw new NeedsUpdate();
    if (!Object.prototype.hasOwnProperty.call(this.handlers, op.type)) throw new NeedsUpdate();
    this.db.exec("SAVEPOINT op");
    const touched = new Set<string>();
    try {
      const cut = cuts.get(op.dev);
      if (cut !== undefined && op.seq > cut) throw new Rejection("RETIRED_DEVICE", op.dev);
      if (op.type !== "JOIN_DEVICE" && !this.db.get("SELECT 1 FROM devices WHERE dev=?", op.dev)) throw new Rejection("UNREGISTERED_DEVICE", op.dev);
      if (op.obj) this.precheck(op);
      (this.handlers[op.type] as (o: Op, t: Set<string>) => void)(op, touched);
      this.db.exec("RELEASE op");
      touched.forEach((x) => this.changed.add(x));
      return null;
    } catch (e) {
      this.db.exec("ROLLBACK TO op");
      this.db.exec("RELEASE op");
      if (e instanceof NeedsUpdate) throw e;
      const r = e instanceof Rejection ? e : this.fromSqlError(e);
      this.db.run("INSERT OR REPLACE INTO rejected_ops VALUES (?,?,?)", op.id, r.reason, r.detail || null);
      return r;
    }
  }
  private fromSqlError(e: unknown): Rejection {
    const m = e instanceof Error ? e.message : String(e);
    const known = /DAG_CYCLE_DETECTED|EDGE_TYPE_VIOLATION|project_invariants|archive_invariants|discard_invariants|stub_only_archive/.exec(m);
    // 制約以外の失敗（型の違う引数など）も、どの端末でも同じ操作で同じように起きる
    // 文言は環境で変わりうるので、複製される表には残さない
    return new Rejection(known ? known[0].toUpperCase() : "INVALID");
  }
  private precheck(op: Op): void {
    const o = this.find(op.obj ?? "");
    if (op.type === "CREATE") {
      if (o) throw new Rejection("EXISTS");
      return;
    }
    if (!o) throw new Rejection("NO_OBJECT");
    if (o.purged_at !== null) throw new Rejection(op.type === "PURGE" ? "ALREADY_PURGED" : "PURGED");
    if (o.discarded_at !== null && op.type !== "RESTORE" && op.type !== "PURGE") {
      throw new Rejection(op.type === "EDIT_SUMMARY" ? "EDIT_DISCARDED" : "DISCARDED");
    }
    if (op.pre && op.pre.state !== o.state) throw new Rejection("PRE_STATE", `${op.pre.state}→${o.state}`);
  }

  // ---- 読み取り ----
  find(id: string): ObjRow | undefined {
    return this.db.get<ObjRow>("SELECT * FROM objects WHERE obj_id=?", id);
  }
  container(id: string): string | null {
    return this.db.get<{ dst_id: string }>("SELECT dst_id FROM edges WHERE src_id=? AND rel_type='PART_OF'", id)?.dst_id ?? null;
  }
  members(folder: string, withDiscarded = false): string[] {
    return this.db
      .all<{ src_id: string }>(
        `SELECT e.src_id FROM edges e JOIN objects o ON o.obj_id=e.src_id WHERE e.dst_id=? AND e.rel_type='PART_OF'
         AND o.purged_at IS NULL ${withDiscarded ? "" : "AND o.discarded_at IS NULL"} ORDER BY e.src_id`, folder)
      .map((r) => r.src_id);
  }
  effective(o: ObjRow): State {
    if (o.state !== "MEMBER") return o.state;
    const c = this.container(o.obj_id);
    return (c ? this.find(c)?.state : undefined) ?? "INBOX";
  }
  /** 範囲の外にいる、ARCHIVE でも廃棄中でもない利用者（§8.1） */
  usersOutside(range: string[]): string[] {
    const inside = new Set(range);
    const out = new Set<string>();
    for (const id of range) {
      for (const e of this.db.all<EdgeRow>("SELECT * FROM edges WHERE dst_id=? AND rel_type='DEPENDS_ON'", id)) {
        const s = this.find(e.src_id);
        if (!s || inside.has(s.obj_id) || s.discarded_at !== null || this.effective(s) === "ARCHIVE") continue;
        out.add(s.obj_id);
      }
    }
    return [...out].sort();
  }
  governedProjects(area: string): string[] {
    return this.db
      .all<{ src_id: string }>(
        `SELECT e.src_id FROM edges e JOIN objects o ON o.obj_id=e.src_id
         WHERE e.dst_id=? AND e.rel_type='GOVERNED_BY' AND o.state='PROJECT' AND o.discarded_at IS NULL ORDER BY 1`, area)
      .map((r) => r.src_id);
  }

  // ---- 書き込みの部品 ----
  private set(id: string, op: Op, touched: Set<string>, values: Record<string, Value>): void {
    const keys = Object.keys(values);
    this.db.run(`UPDATE objects SET ${keys.map((k) => `${k}=?`).join(",")}${keys.length ? "," : ""}last_op=? WHERE obj_id=?`, ...keys.map((k) => values[k] ?? null), op.id, id);
    touched.add(id);
  }
  private sever(e: EdgeRow, op: Op, touched: Set<string>): void {
    this.db.run("DELETE FROM edges WHERE src_id=? AND dst_id=? AND rel_type=?", e.src_id, e.dst_id, e.rel_type);
    this.db.run("INSERT OR REPLACE INTO severed_edges VALUES (?,?,?,?)", op.id, e.src_id, e.dst_id, e.rel_type);
    this.markRelation(e, op, touched);
  }
  /** 関係は写し（frontmatter）にも出るので、持ち主の版を進める */
  private markRelation(e: { src_id: string; dst_id: string; rel_type: Rel }, op: Op, touched: Set<string>): void {
    if (e.rel_type === "GOVERNED_BY" || e.rel_type === "DEPENDS_ON") this.db.run("UPDATE objects SET last_op=? WHERE obj_id=? AND purged_at IS NULL", op.id, e.src_id);
    touched.add(e.src_id);
    touched.add(e.dst_id);
  }
  private valid(e: { src_id: string; dst_id: string; rel_type: Rel }): boolean {
    const s = this.find(e.src_id);
    const d = this.find(e.dst_id);
    if (!s || !d) return false;
    switch (e.rel_type) {
      case "PART_OF": return s.state === "MEMBER" && d.kind === "FOLDER" && d.state !== "MEMBER";
      case "GOVERNED_BY": return s.state === "PROJECT" && d.state === "AREA";
      case "DEPENDS_ON": return ["PROJECT", "AREA", "MEMBER", "RESOURCE"].includes(s.state) && (d.state === "RESOURCE" || (d.state === "MEMBER" && this.effective(d) === "RESOURCE"));
      case "FORKED_FROM": return s.state !== "ARCHIVE";
    }
  }
  /** 型が合わなくなった関係を、同じ操作の中で外す（§4.1） */
  private severInvalid(range: string[], op: Op, touched: Set<string>): void {
    for (const id of range) {
      const edges = this.db.all<EdgeRow>("SELECT * FROM edges WHERE (src_id=? OR dst_id=?) AND rel_type IN ('GOVERNED_BY','DEPENDS_ON') ORDER BY src_id,dst_id,rel_type", id, id);
      for (const e of edges) {
        // 凍結済みの側の関係は当時の記録なので触らない
        if (this.find(e.src_id)?.state === "ARCHIVE") continue;
        if (!this.valid(e)) this.sever(e, op, touched);
      }
    }
  }
  /** 取り消し：元の操作が外した関係のうち、今も張れるものだけを戻す（§13.7） */
  private restoreSevered(undoOf: string | undefined, op: Op, touched: Set<string>): void {
    if (!undoOf || idTime(op.id) - idTime(undoOf) > UNDO_WINDOW) return;
    for (const e of this.db.all<EdgeRow>("SELECT * FROM severed_edges WHERE op_id=? ORDER BY src_id,dst_id,rel_type", undoOf)) {
      if (this.find(e.src_id)?.discarded_at !== null || this.find(e.dst_id)?.discarded_at !== null || !this.valid(e)) continue;
      this.db.exec("SAVEPOINT edge");
      try {
        this.db.run("INSERT INTO edges VALUES (?,?,?,?)", e.src_id, e.dst_id, e.rel_type, op.id);
        this.markRelation(e, op, touched);
      } catch {
        this.db.exec("ROLLBACK TO edge");
      }
      this.db.exec("RELEASE edge");
    }
  }
  private attrs(a: ProjectAttrs): Record<string, Value> {
    const v: Record<string, Value> = {};
    if (a.lease_until !== undefined) v.lease_until = a.lease_until;
    if (a.exit_criteria !== undefined) v.exit_criteria = a.exit_criteria;
    if (a.next_step !== undefined) v.next_step = a.next_step;
    return v;
  }
  /** 状態の変化に合わせて、Project だった期間の記録を進める（§8.2） */
  private spell(id: string, from: State | null, to: State, op: Op, by: "DONE" | "DROPPED" | "LEFT" = "LEFT", undoOf?: string): void {
    const at = idTime(op.id);
    if (from === "PROJECT" && to !== "PROJECT") {
      this.db.run("UPDATE project_spells SET ended_at=max(?,started_at), ended_by=? WHERE obj_id=? AND ended_at IS NULL", at, by, id);
    }
    if (to === "PROJECT" && from !== "PROJECT") {
      const last = this.db.get<{ start_op: string; ended_at: number | null }>("SELECT start_op, ended_at FROM project_spells WHERE obj_id=? ORDER BY start_op DESC LIMIT 1", id);
      if (undoOf && last?.ended_at === idTime(undoOf)) this.db.run("UPDATE project_spells SET ended_at=NULL, ended_by=NULL WHERE start_op=?", last.start_op);
      else this.db.run("INSERT INTO project_spells VALUES (?,?,?,NULL,NULL)", op.id, id, at);
      this.db.run("UPDATE clocks SET grace_from=? WHERE obj_id=?", at, id);
    }
  }
  private folderFor(id: string): ObjRow {
    const f = this.find(id);
    if (!f || f.kind !== "FOLDER" || f.state === "MEMBER") throw new Rejection("NOT_A_FOLDER");
    if (f.state === "ARCHIVE") throw new Rejection("FROZEN_FOLDER");
    if (f.discarded_at !== null) throw new Rejection("DISCARDED");
    return f;
  }
  private assertLeavable(o: ObjRow, range: string[], to: State): void {
    if (o.state === "AREA" && to !== "AREA" && this.governedProjects(o.obj_id).length) throw new Rejection("AREA_IN_USE");
    if (o.state === "RESOURCE" && (to === "INBOX" || to === "ARCHIVE") && this.usersOutside(range).length) throw new Rejection("RESOURCE_IN_USE");
  }
  private range(o: ObjRow, withDiscarded = false): string[] {
    return o.kind === "FOLDER" ? [o.obj_id, ...this.members(o.obj_id, withDiscarded)] : [o.obj_id];
  }

  private readonly handlers: { [T in OpType]: (op: OpOf<T>, touched: Set<string>) => void } = {
    CREATE: (op, touched) => {
      const a = op.args;
      const id = op.obj ?? "";
      if (isBlank(a.title)) throw new Rejection("BLANK_TITLE");
      if (a.container) this.folderFor(a.container);
      const state: State = a.container ? "MEMBER" : a.state;
      if ((state as string) === "ARCHIVE" || (!a.container && (state as string) === "MEMBER")) throw new Rejection("INVALID");
      this.db.run(
        "INSERT INTO objects(obj_id,kind,title,state,lease_until,exit_criteria,next_step,last_op) VALUES (?,?,?,?,?,?,?,?)",
        id, a.kind, a.title, state, a.lease_until ?? null, a.exit_criteria ?? null, a.next_step ?? null, op.id);
      this.db.run("INSERT INTO clocks VALUES (?,?,?)", id, idTime(op.id), idTime(op.id));
      this.db.run("INSERT INTO activity VALUES (?,0,?)", id, idTime(op.id));
      if (a.container) {
        this.db.run("INSERT INTO edges VALUES (?,?,'PART_OF',?)", id, a.container, op.id);
        touched.add(a.container);
      }
      this.spell(id, null, state, op);
      touched.add(id);
    },
    PLACE: (op, touched) => {
      const a = op.args;
      const o = this.need(op.obj);
      if (o.state === "ARCHIVE") throw new Rejection("FROZEN");
      const from = this.container(o.obj_id);
      if (from && this.find(from)?.state === "ARCHIVE") throw new Rejection("FROZEN_FOLDER");
      if (a.to === from) return; // 同じ所属なら何も変えない（2台が同じ照合をしても結果が同じになる）
      const members = o.kind === "FOLDER" ? this.members(o.obj_id, true) : [];
      if (a.to !== null) {
        if (a.to === o.obj_id) throw new Rejection("INTO_ITSELF");
        this.folderFor(a.to);
        if (o.state === "AREA" && this.governedProjects(o.obj_id).length) throw new Rejection("AREA_IN_USE");
      }
      const state: State = a.to !== null ? "MEMBER" : a.state ?? "INBOX";
      if ((state as string) === "ARCHIVE" || (a.to === null && (state as string) === "MEMBER")) throw new Rejection("INVALID");
      for (const id of [o.obj_id, ...members]) this.db.run("DELETE FROM edges WHERE src_id=? AND rel_type='PART_OF'", id);
      this.set(o.obj_id, op, touched, { state, prev_container: from ?? "", ...this.attrs(a) });
      if (a.to !== null) {
        // 入れ子にしたフォルダの中身は、新しい最上位フォルダの配下になる
        for (const id of [o.obj_id, ...members]) {
          this.db.run("INSERT INTO edges VALUES (?,?,'PART_OF',?)", id, a.to, op.id);
          touched.add(id);
        }
        touched.add(a.to);
      }
      if (from) touched.add(from);
      this.spell(o.obj_id, o.state, state, op, "LEFT", a.undo_of);
      this.severInvalid([o.obj_id, ...members], op, touched);
      this.restoreSevered(a.undo_of, op, touched);
    },
    SET_ATTR: (op, touched) => {
      const o = this.need(op.obj);
      if (this.effective(o) === "ARCHIVE") throw new Rejection("FROZEN");
      const v = this.attrs(op.args);
      if (op.args.title !== undefined) {
        if (isBlank(op.args.title)) throw new Rejection("BLANK_TITLE");
        v.title = op.args.title;
      }
      this.set(o.obj_id, op, touched, v);
      if (op.args.renew) this.db.run("UPDATE clocks SET grace_from=? WHERE obj_id=?", idTime(op.id), o.obj_id);
    },
    TRANSITION: (op, touched) => {
      const o = this.need(op.obj);
      const to = op.args.to;
      if (!TRANSITIONS[o.state]?.includes(to)) throw new Rejection("NO_TRANSITION", `${o.state}→${to}`);
      const range = this.range(o);
      this.assertLeavable(o, range, to);
      this.set(o.obj_id, op, touched, { state: to, ...this.attrs(op.args) });
      this.spell(o.obj_id, o.state, to, op, "LEFT", op.args.undo_of);
      this.severInvalid(range, op, touched);
      this.restoreSevered(op.args.undo_of, op, touched);
      range.forEach((x) => touched.add(x));
    },
    LINK_ADD: (op, touched) => {
      const o = this.need(op.obj);
      const { dst, rel, base } = op.args;
      const d = this.need(dst);
      if (d.discarded_at !== null) throw new Rejection("DISCARDED");
      if ((rel as string) === "PART_OF") throw new Rejection("INVALID");
      if (rel !== "FORKED_FROM" && this.effective(o) === "ARCHIVE") throw new Rejection("FROZEN");
      if (this.db.get("SELECT 1 FROM edges WHERE src_id=? AND dst_id=? AND rel_type=?", o.obj_id, dst, rel)) throw new Rejection("EDGE_EXISTS");
      if (rel === "GOVERNED_BY" && this.db.get("SELECT 1 FROM edges WHERE src_id=? AND rel_type='GOVERNED_BY'", o.obj_id)) throw new Rejection("HAS_AREA");
      this.db.run("INSERT INTO edges VALUES (?,?,?,?)", o.obj_id, dst, rel, op.id);
      if (rel === "FORKED_FROM" && isHash(base)) this.db.run("INSERT OR REPLACE INTO fork_bases VALUES (?,?,?)", o.obj_id, hashBlob(base), op.id);
      this.markRelation({ src_id: o.obj_id, dst_id: dst, rel_type: rel }, op, touched);
    },
    LINK_REMOVE: (op, touched) => {
      const o = this.need(op.obj);
      const { dst, rel } = op.args;
      if (this.effective(o) === "ARCHIVE") throw new Rejection("FROZEN");
      if ((rel as string) === "PART_OF") throw new Rejection("INVALID");
      if (!this.db.get("SELECT 1 FROM edges WHERE src_id=? AND dst_id=? AND rel_type=?", o.obj_id, dst, rel)) throw new Rejection("NO_EDGE");
      this.db.run("DELETE FROM edges WHERE src_id=? AND dst_id=? AND rel_type=?", o.obj_id, dst, rel);
      this.markRelation({ src_id: o.obj_id, dst_id: dst, rel_type: rel }, op, touched);
    },
    FREEZE: (op, touched) => {
      const o = this.need(op.obj);
      const a = op.args;
      if (o.state !== "PROJECT" && o.state !== "AREA" && o.state !== "RESOURCE") throw new Rejection("NO_TRANSITION", `${o.state}→ARCHIVE`);
      const members = o.kind === "FOLDER" ? this.members(o.obj_id) : [];
      const listed = Object.keys(a.members ?? {}).sort();
      if (listed.join() !== members.join()) throw new Rejection("MEMBERS_CHANGED");
      this.assertLeavable(o, [o.obj_id, ...members], "ARCHIVE");
      const at = idTime(op.id);
      const freeze = (id: string, from: State, hex: string, snap: string, outcome: string | null) => {
        if (!isHash(hex)) throw new Rejection("INVALID");
        this.set(id, op, touched, { state: "ARCHIVE", archived_from: from, archived_at: at, frozen_hash: hashBlob(hex) });
        this.db.run("INSERT INTO archive_snapshots(snap_op,obj_id,archived_from,archived_at,frozen_hash,outcome) VALUES (?,?,?,?,?,?)", snap, id, from, at, hashBlob(hex), outcome);
      };
      freeze(o.obj_id, o.state, a.frozen_hash, op.id, o.state === "PROJECT" ? a.outcome ?? null : null);
      // snap_op は主キーなので、配下の行は「操作/配下」で区別する
      for (const m of members) freeze(m, "MEMBER", a.members[m] ?? "", `${op.id}/${m}`, null);
      for (const p of a.pins ?? []) {
        const t = this.find(p.target);
        if (!t || t.purged_at !== null || !isHash(p.hash)) continue;
        this.db.run("INSERT OR IGNORE INTO pins VALUES (?,?,?,?,?)", op.id, p.target, hashBlob(p.hash), p.via, p.depth);
      }
      this.spell(o.obj_id, o.state, "ARCHIVE", op, a.outcome ?? "DONE");
    },
    UNFREEZE: (op, touched) => {
      const o = this.need(op.obj);
      if (o.state !== "ARCHIVE" || o.archived_from === "MEMBER") throw new Rejection("NOT_FROZEN_ROOT");
      if ((op.args.to as string) === "ARCHIVE" || (op.args.to as string) === "MEMBER") throw new Rejection("INVALID");
      const range = this.range(o, true);
      const open = { archived_from: null, archived_at: null, frozen_hash: null };
      for (const id of range) {
        const m = this.find(id);
        if (m?.state !== "ARCHIVE") continue;
        if (m.hydration === "STUB") throw new Rejection("STUB");
        const root = id === o.obj_id;
        this.set(id, op, touched, { ...open, state: root ? op.args.to : "MEMBER", ...(root ? this.attrs(op.args) : {}) });
        this.db.run("UPDATE archive_snapshots SET reopened_op=? WHERE obj_id=? AND reopened_op IS NULL", op.id, id);
      }
      this.spell(o.obj_id, "ARCHIVE", op.args.to, op, "LEFT", op.args.undo_of);
      this.severInvalid(range, op, touched);
      this.restoreSevered(op.args.undo_of, op, touched);
    },
    DEHYDRATE: (op, touched) => this.hydrate(op, touched, "STUB"),
    REHYDRATE: (op, touched) => this.hydrate(op, touched, "HYDRATED"),
    EDIT_SUMMARY: (op) => {
      const o = this.need(op.obj);
      const amount = Math.floor(op.args.amount);
      if (!(amount > 0)) throw new Rejection("INVALID");
      const id = this.container(o.obj_id) ?? o.obj_id;
      if (this.find(id)?.state === "ARCHIVE") throw new Rejection("FROZEN");
      const at = idTime(op.id);
      this.db.run("INSERT INTO edit_days VALUES (?,?,?) ON CONFLICT DO UPDATE SET amount=amount+excluded.amount", id, Math.floor(at / DAY), amount);
      const e = this.db.get<{ energy: number; energy_at: number }>("SELECT energy, energy_at FROM activity WHERE obj_id=?", id);
      if (e) this.db.run("UPDATE activity SET energy=?, energy_at=? WHERE obj_id=?", addEnergy(e.energy, e.energy_at, at, amount), Math.max(at, e.energy_at), id);
      this.changed.add(id);
    },
    DISCARD: (op, touched) => {
      const o = this.need(op.obj);
      if (o.state === "ARCHIVE" && o.archived_from === "MEMBER") throw new Rejection("FROZEN");
      const range = this.range(o);
      if (o.state === "AREA" && this.governedProjects(o.obj_id).length) throw new Rejection("AREA_IN_USE");
      if (this.usersOutside(range).length) throw new Rejection("RESOURCE_IN_USE");
      for (const id of range) this.set(id, op, touched, { discarded_at: idTime(op.id), discarded_op: op.id });
      this.db.run("UPDATE project_spells SET ended_at=max(?,started_at), ended_by='LEFT' WHERE obj_id=? AND ended_at IS NULL", idTime(op.id), o.obj_id);
    },
    RESTORE: (op, touched) => {
      const o = this.need(op.obj);
      if (o.discarded_op === null) throw new Rejection("NOT_DISCARDED");
      if (this.originOf(o.discarded_op) !== o.obj_id) throw new Rejection("NOT_ORIGIN");
      const ids = this.db.all<{ obj_id: string }>("SELECT obj_id FROM objects WHERE discarded_op=? ORDER BY 1", o.discarded_op).map((r) => r.obj_id);
      const discardedAt = o.discarded_at;
      for (const id of ids) this.set(id, op, touched, { discarded_at: null, discarded_op: null });
      for (const id of ids) {
        const c = this.container(id);
        const folder = c ? this.find(c) : undefined;
        if (c && folder && this.find(id)?.state === "MEMBER" && (folder.state === "ARCHIVE" || folder.discarded_at !== null)) {
          this.db.run("DELETE FROM edges WHERE src_id=? AND rel_type='PART_OF'", id);
          this.set(id, op, touched, { state: "INBOX", prev_container: c });
        }
        for (const e of this.db.all<EdgeRow>("SELECT * FROM edges WHERE (src_id=? OR dst_id=?) AND rel_type<>'PART_OF' ORDER BY src_id,dst_id,rel_type", id, id)) {
          const other = this.find(e.src_id === id ? e.dst_id : e.src_id);
          const frozenRecord = this.find(e.src_id)?.state === "ARCHIVE";
          if (other?.discarded_at !== null || (!frozenRecord && !this.valid(e))) this.sever(e, op, touched);
        }
      }
      if (this.find(o.obj_id)?.state === "PROJECT") {
        this.db.run("UPDATE project_spells SET ended_at=NULL, ended_by=NULL WHERE obj_id=? AND ended_at=? AND ended_by='LEFT'", o.obj_id, discardedAt);
        if (!this.db.get("SELECT 1 FROM project_spells WHERE obj_id=? AND ended_at IS NULL", o.obj_id)) this.db.run("INSERT INTO project_spells VALUES (?,?,?,NULL,NULL)", op.id, o.obj_id, idTime(op.id));
      }
    },
    PURGE: (op, touched) => {
      const o = this.need(op.obj);
      if (o.discarded_op === null) throw new Rejection("NOT_DISCARDED");
      const same = this.db.all<{ obj_id: string }>("SELECT obj_id FROM objects WHERE discarded_op=? AND purged_at IS NULL", o.discarded_op).map((r) => r.obj_id);
      if (this.originOf(o.discarded_op) !== o.obj_id) throw new Rejection("NOT_ORIGIN");
      // フォルダは丸ごと消えるので、先に個別に捨てた配下も含む
      const ids = [...new Set([...same, ...this.range(o, true)])].sort();
      for (const id of ids) {
        this.db.run("DELETE FROM edges WHERE src_id=? OR dst_id=?", id, id);
        this.db.run("DELETE FROM severed_edges WHERE src_id=? OR dst_id=?", id, id);
        this.set(id, op, touched, { purged_at: idTime(op.id), title: "", exit_criteria: null, next_step: null, lease_until: null });
        if (op.args.erase) this.db.run("UPDATE archive_snapshots SET erased_op=? WHERE obj_id=? AND erased_op IS NULL", op.id, id);
      }
    },
    MERGE_BACK: (op, touched) => {
      const o = this.need(op.obj);
      if (!isHash(op.args.base)) throw new Rejection("INVALID");
      if (!this.db.get("SELECT 1 FROM edges WHERE src_id=? AND rel_type='FORKED_FROM'", o.obj_id)) throw new Rejection("NO_EDGE");
      this.db.run("INSERT OR REPLACE INTO fork_bases VALUES (?,?,?)", o.obj_id, hashBlob(op.args.base), op.id);
      touched.add(o.obj_id);
    },
    JOIN_DEVICE: (op) => {
      if (this.db.get("SELECT 1 FROM devices WHERE dev=?", op.dev)) throw new Rejection("EXISTS");
      this.db.run("INSERT INTO devices VALUES (?,?,NULL,?)", op.dev, op.id, op.args.rules);
    },
    RETIRE_DEVICE: (op) => {
      const d = this.db.get<{ cut_seq: number | null }>("SELECT cut_seq FROM devices WHERE dev=?", op.args.dev);
      if (!d) throw new Rejection("NO_OBJECT");
      if (d.cut_seq !== null) throw new Rejection("ALREADY_RETIRED");
      this.db.run("UPDATE devices SET cut_seq=? WHERE dev=?", op.args.cut_seq, op.args.dev);
    },
    ACK: (op) => {
      this.db.run("UPDATE devices SET max_rules=? WHERE dev=?", op.args.rules, op.dev);
      for (const h of op.args.attest ?? []) {
        if (isHash(h)) this.db.run("INSERT OR REPLACE INTO attestations VALUES (?,?,?)", hashBlob(h), op.dev, idTime(op.id));
      }
    },
    UPGRADE_RULES: (op) => {
      if (op.args.to <= this.rules()) throw new Rejection("INVALID");
      this.db.run("UPDATE meta SET value=? WHERE key='rules'", String(op.args.to));
    },
  };

  private need(id: string | undefined): ObjRow {
    const o = id ? this.find(id) : undefined;
    if (!o) throw new Rejection("NO_OBJECT");
    return o;
  }
  private hydrate(op: Op, touched: Set<string>, to: "STUB" | "HYDRATED"): void {
    const o = this.need(op.obj);
    if (o.state !== "ARCHIVE" || o.archived_from === "MEMBER") throw new Rejection("NOT_FROZEN_ROOT");
    if (o.hydration === to) throw new Rejection("EXISTS");
    for (const id of this.range(o)) this.set(id, op, touched, { hydration: to });
  }
  /** 同じ DISCARD で捨てたものの起点（操作の対象そのもの） */
  private originOf(discardOp: string): string | undefined {
    const rows = this.db.all<Row>("SELECT obj_id FROM objects WHERE discarded_op=?", discardOp).map((r) => r.obj_id as string);
    if (rows.length === 1) return rows[0];
    return rows.find((id) => this.find(id)?.kind === "FOLDER" && rows.some((m) => this.container(m) === id));
  }
}
export type { ObjRow, EdgeRow };
export type AnyArgs = OpArgs[OpType];
