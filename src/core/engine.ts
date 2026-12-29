import { decodeCheckpoint, dump, encodeCheckpoint, load, type Checkpoint } from "./checkpoint";
import { Hlc, idTime } from "./hlc";
import type { LocalStore, StoreIO } from "./io";
import { decodeOp, encodeOp, GENESIS, LOG_DIR, LogReader, LogWriter } from "./oplog";
import { STORE } from "./paths";
import { NeedsUpdate, QUIET, Reducer, Rejection } from "./reducer";
import { DDL, TRIGGERS } from "./schema";
import { Db } from "./sqlite";
import { DAY, RULES, type LoggedOp, type Op, type OpArgs, type OpType, type Seen, type State } from "./types";
import { canonical, fromUtf8, Mutex, randomBytes, toHex, utf8 } from "./util";
import { compress, decompress, GENERATION, loadZstd } from "./zstd";

export type Draft = { [T in OpType]: { type: T; obj?: string; args: OpArgs[T] } }[OpType];
export type IssueResult = { ok: true; ops: LoggedOp[] } | { ok: false; rejection: Rejection; index: number };
export interface ChangeEvent { ids: Set<string>; all: boolean; local: boolean; rejected: { op: LoggedOp; rejection: Rejection }[] }
interface Identity { dev: string; seq: number; hash: string; pending: string[] }
interface Snapshot { last: string; index: number; image: Uint8Array }

export const CHECKPOINT_DIR = `${STORE}/checkpoints`;
export const FORMAT = "2";
const SNAPSHOT_EVERY = 1000;
export const CHECKPOINT_MIN_AGE = 7 * DAY;
export const TRUNCATE_GRACE = 30 * DAY;
export const ACK_DELAY = DAY;
export const RETIRE_AFTER = 180 * DAY;
export const CLOCK_AHEAD = 3_600_000;

export interface EngineEnv { io: StoreIO; local: LocalStore; now: () => number; readme?: string; random?: (n: number) => Uint8Array }

/** 操作ログと状態。確定点はログへの1行の追記（§4.4） */
export class Engine {
  db!: Db;
  private reducer!: Reducer;
  private base: Checkpoint | null = null;
  /** base より後の操作。id 順 */
  ops: LoggedOp[] = [];
  private readonly byId = new Map<string, LoggedOp[]>();
  private byDev = new Map<string, Map<number, LoggedOp[]>>();
  private applied = 0;
  private snapshots: Snapshot[] = [];
  private cuts = new Map<string, number>();
  private readonly hlc = new Hlc();
  private reader: LogReader;
  private writer!: LogWriter;
  private me!: Identity;
  private readonly lock = new Mutex();
  /** 扱えない規則に出会って止まった操作（§4.7） */
  blocked: string | null = null;
  readonly late: LoggedOp[] = [];
  readonly clockWarnings = new Set<string>();
  readonly badFiles = new Set<string>();
  forked = false;
  onChange: (e: ChangeEvent) => void = () => undefined;

  constructor(private readonly env: EngineEnv) {
    this.reader = new LogReader(env.io);
  }

  get dev(): string {
    return this.me.dev;
  }
  get joined(): boolean {
    return !!this.db.get("SELECT 1 FROM devices WHERE dev=? AND cut_seq IS NULL", this.me.dev);
  }

  // ---- 起動 ----
  async open(): Promise<void> {
    await loadZstd();
    await this.loadBase();
    const { ops, bad } = await this.reader.poll();
    bad.forEach((b) => this.badFiles.add(b));
    await this.identify(ops);
    this.lockedIngest(ops, false);
    await this.rotateIfRetired();
    if ((await this.env.io.stat(`${STORE}/FORMAT`)) && !this.joined && !this.blocked) await this.join();
  }
  private async loadBase(): Promise<void> {
    const files = (await this.env.io.list(CHECKPOINT_DIR)).files.filter((f) => f.endsWith(`.json.${GENERATION}.zst`)).sort().reverse();
    for (const f of files) {
      const raw = await this.env.io.read(`${CHECKPOINT_DIR}/${f}`);
      const bytes = raw && decompress(raw, 1 << 29);
      const c = bytes && decodeCheckpoint(bytes);
      if (!c || !f.startsWith(c.last)) continue;
      const db = await Db.open();
      try {
        db.exec(DDL);
        load(db, c);
      } catch {
        db.close();
        this.badFiles.add(`${CHECKPOINT_DIR}/${f}`);
        continue;
      }
      this.base = c;
      this.setDb(db);
      break;
    }
    if (!this.base) {
      const db = await Db.open();
      db.exec(DDL + TRIGGERS);
      this.setDb(db);
    }
    this.snapshots = [{ last: this.base?.last ?? "", index: 0, image: this.db.export() }];
    if (this.base) this.hlc.observe(this.base.last);
    this.readCuts();
  }
  private setDb(db: Db): void {
    this.db?.close();
    this.db = db;
    this.reducer = new Reducer(db);
  }
  /** デバイス ID を確かめる（§4.2）。自分が書いた覚えのない行があれば、複製されたとみなして新しい ID にする */
  private async identify(ops: LoggedOp[]): Promise<void> {
    const saved = this.env.local.get<Identity>("device");
    if (saved) {
      const mine = ops.filter((o) => o.dev === saved.dev).sort((a, b) => a.seq - b.seq);
      const last = mine[mine.length - 1];
      const seq = last?.seq ?? this.base?.frontier[saved.dev]?.[0] ?? 0;
      const h = last?.hash ?? this.base?.frontier[saved.dev]?.[1] ?? GENESIS;
      const extra = seq - saved.seq;
      const fork = mine.some((o, i) => mine[i + 1]?.seq === o.seq && mine[i + 1]?.hash !== o.hash);
      const known = extra === 0 ? h === saved.hash : extra > 0 && saved.pending[extra - 1] === h;
      if (known && !fork) {
        this.me = { dev: saved.dev, seq, hash: h, pending: [] };
      } else if (saved.seq === 0 && seq === 0) {
        this.me = saved;
      }
    }
    if (!this.me) this.newIdentity();
    this.save();
    this.writer = new LogWriter(this.env.io, this.me.dev);
    await this.writer.open();
  }
  private newIdentity(): void {
    this.me = { dev: `dev-${toHex((this.env.random ?? randomBytes)(4))}`, seq: 0, hash: GENESIS, pending: [] };
  }
  private save(): void {
    this.env.local.set("device", this.me);
  }
  private async rotateIfRetired(): Promise<void> {
    if (!this.cuts.has(this.me.dev)) return;
    this.newIdentity();
    this.save();
    this.writer = new LogWriter(this.env.io, this.me.dev);
    await this.writer.open();
  }
  private async join(): Promise<void> {
    if (!(await this.env.io.stat(`${STORE}/FORMAT`))) {
      await this.env.io.write(`${STORE}/FORMAT`, utf8(FORMAT + "\n"));
      if (this.env.readme) await this.env.io.write(`${STORE}/README.txt`, utf8(this.env.readme));
    }
    const r = await this.commit([{ type: "JOIN_DEVICE", args: { rules: RULES } }]);
    if (!r.ok) throw new Error(`JOIN_FAILED ${r.rejection.reason}`);
  }

  // ---- 受け取り ----
  /** 他端末のログの新しい行を取り込む */
  poll(): Promise<number> {
    return this.lock.run(async () => {
      const { ops, bad } = await this.reader.poll();
      bad.forEach((b) => this.badFiles.add(b));
      const n = this.lockedIngest(ops, false);
      if (this.forkOf(this.me.dev)) {
        // バックアップからの復元などで、自分の ID のログが分岐していた
        this.newIdentity();
        this.save();
        this.writer = new LogWriter(this.env.io, this.me.dev);
        await this.writer.open();
        await this.join();
      } else await this.rotateIfRetired();
      return n;
    });
  }
  /** 受け取った操作を加える（模擬環境では直接呼ぶ） */
  ingest(ops: LoggedOp[]): Promise<number> {
    return this.lock.run(() => this.lockedIngest(ops, false));
  }
  private lockedIngest(incoming: LoggedOp[], local: boolean): number {
    const fresh: LoggedOp[] = [];
    for (const op of incoming) {
      const same = this.byId.get(op.id);
      if (same?.some((o) => o.hash === op.hash)) continue;
      const f = this.base?.frontier[op.dev];
      if (f && op.seq <= f[0]) continue;
      if (this.base && op.id <= this.base.last) {
        // 安定した範囲より古い操作。退役した端末か未登録の端末からしか届かない
        if (!this.late.some((o) => o.hash === op.hash)) this.late.push(op);
        continue;
      }
      if (same) same.push(op);
      else this.byId.set(op.id, [op]);
      const dev = this.byDev.get(op.dev) ?? new Map<number, LoggedOp[]>();
      this.byDev.set(op.dev, dev);
      const at = dev.get(op.seq);
      if (at) at.push(op);
      else dev.set(op.seq, [op]);
      this.hlc.observe(op.id);
      if (idTime(op.id) > this.env.now() + CLOCK_AHEAD && op.dev !== this.me?.dev) this.clockWarnings.add(op.dev);
      fresh.push(op);
    }
    if (!fresh.length) return 0;
    fresh.sort(order);
    const head = this.ops[this.applied - 1];
    let from = fresh[0] as LoggedOp;
    const inOrder = this.ops.length === 0 || order(this.ops[this.ops.length - 1] as LoggedOp, from) < 0;
    this.ops.push(...fresh);
    if (!inOrder) this.ops.sort(order);
    // 退役で無効になる操作を既に適用していたら、そこまで戻る
    if (fresh.some((o) => o.type === "RETIRE_DEVICE")) {
      this.readCuts();
      const hit = this.ops.slice(0, this.applied).find((o) => o.seq > (this.cuts.get(o.dev) ?? Infinity));
      if (hit && order(hit, from) < 0) from = hit;
    }
    const event: ChangeEvent = { ids: new Set(), all: false, local, rejected: [] };
    if (head && order(from, head) <= 0) this.rewind(from, event);
    this.applyRest(event);
    if (event.ids.size || event.rejected.length || event.all) this.onChange(event);
    return fresh.length;
  }
  /** 退役だけを先に id 順で処理し、端末ごとの cut_seq を決める（§4.5） */
  private readCuts(): void {
    const cuts = new Map<string, number>();
    for (const d of this.baseCuts()) cuts.set(d[0], d[1]);
    for (const o of this.ops) {
      if (o.type !== "RETIRE_DEVICE" || cuts.has(o.args.dev) || o.seq > (cuts.get(o.dev) ?? Infinity)) continue;
      if (Number.isSafeInteger(o.args.cut_seq)) cuts.set(o.args.dev, Math.max(o.args.cut_seq, this.base?.frontier[o.args.dev]?.[0] ?? 0));
    }
    this.cuts = cuts;
  }
  private baseCuts(): [string, number][] {
    const t = this.base?.tables.devices;
    if (!t) return [];
    const dev = t.cols.indexOf("dev");
    const cut = t.cols.indexOf("cut_seq");
    return t.rows.filter((r) => r[cut] !== null).map((r) => [String(r[dev]), Number(r[cut])]);
  }
  private marks(): Map<string, string> {
    return new Map(this.db.all<{ id: string; m: string }>("SELECT obj_id AS id, last_op||'/'||state||'/'||ifnull(discarded_op,'')||'/'||ifnull(purged_at,'') AS m FROM objects").map((r) => [r.id, r.m]));
  }
  private rewind(to: LoggedOp, event: ChangeEvent): void {
    const before = this.marks();
    while (this.snapshots.length > 1 && (this.snapshots[this.snapshots.length - 1] as Snapshot).last >= to.id) this.snapshots.pop();
    const s = this.snapshots[this.snapshots.length - 1] as Snapshot;
    this.setDb(this.db.reopen(s.image));
    this.applied = s.index;
    this.applyRest(event, true);
    const after = this.marks();
    for (const [id, m] of after) if (before.get(id) !== m) event.ids.add(id);
    for (const id of before.keys()) if (!after.has(id)) event.ids.add(id);
    event.all = true;
  }
  private applyRest(event: ChangeEvent, quiet = false): void {
    this.db.exec("BEGIN");
    this.blocked = null;
    try {
      while (this.applied < this.ops.length) {
        const op = this.ops[this.applied] as LoggedOp;
        const r = this.reducer.apply(op, this.cuts);
        this.applied++;
        if (r && op.dev === this.me?.dev && !QUIET.has(r.reason) && !quiet) event.rejected.push({ op, rejection: r });
        const last = this.snapshots[this.snapshots.length - 1] as Snapshot;
        if (this.applied - last.index >= SNAPSHOT_EVERY) {
          this.db.exec("COMMIT");
          this.snapshots.push({ last: op.id, index: this.applied, image: this.db.export() });
          if (this.snapshots.length > 4) this.snapshots.splice(1, 1);
          this.db.exec("BEGIN");
        }
      }
    } catch (e) {
      if (!(e instanceof NeedsUpdate)) throw e;
      this.blocked = this.ops[this.applied]?.id ?? "?";
    } finally {
      this.db.exec("COMMIT");
    }
    this.reducer.changed.forEach((x) => event.ids.add(x));
    this.reducer.changed.clear();
  }

  // ---- 発行 ----
  /** 発行したら棄却されるかを、本物の適用で試して確かめる。状態は変えない */
  check(drafts: Draft[]): { rejection: Rejection; index: number } | null {
    const r = this.attempt(drafts);
    return "rejection" in r ? r : null;
  }
  private attempt(drafts: Draft[]): { ops: LoggedOp[]; lines: string[] } | { rejection: Rejection; index: number } {
    if (this.blocked) return { rejection: new Rejection("NEEDS_UPDATE"), index: 0 };
    const ops: LoggedOp[] = [];
    const lines: string[] = [];
    let { seq, hash: prev } = this.me;
    const seen = this.seenNow();
    // 未登録の端末の試しでは、登録されたものとして判定する
    const guest = !this.joined && drafts[0]?.type !== "JOIN_DEVICE";
    this.db.exec("SAVEPOINT attempt");
    const kept = new Set(this.reducer.changed);
    try {
      if (guest) this.db.run("INSERT OR REPLACE INTO devices VALUES (?,?,NULL,?)", this.me.dev, "", RULES);
      for (const [index, d] of drafts.entries()) {
        const o = d.obj && d.type !== "CREATE" ? this.reducer.find(d.obj) : undefined;
        const op = {
          v: 2, id: this.hlc.next(this.env.now(), this.me.dev), dev: this.me.dev, seq: ++seq, type: d.type, obj: d.obj,
          pre: o ? { state: o.state } : undefined, args: d.args, seen, prev,
        } as unknown as Omit<Op, "crc">;
        const line = encodeOp(op);
        const parsed = decodeOp(line, this.me.dev);
        if (!("op" in parsed)) throw new Error("ENCODE_FAILED");
        prev = parsed.op.hash;
        const rejection = this.reducer.apply(parsed.op, this.cuts);
        if (rejection) return { rejection, index };
        ops.push(parsed.op);
        lines.push(line);
      }
      return { ops, lines };
    } finally {
      this.db.exec("ROLLBACK TO attempt");
      this.db.exec("RELEASE attempt");
      this.reducer.changed.clear();
      kept.forEach((x) => this.reducer.changed.add(x));
    }
  }
  /** まとめて検査し、1つでも前提を満たさなければ何も書かない */
  issue(drafts: Draft[]): Promise<IssueResult> {
    return this.lock.run(async () => {
      if (!drafts.length) return { ok: true, ops: [] };
      const bad = this.check(drafts);
      if (bad) return { ok: false, ...bad };
      if (!this.joined) await this.join();
      return this.commit(drafts);
    });
  }
  private async commit(drafts: Draft[]): Promise<IssueResult> {
    const r = this.attempt(drafts);
    if ("rejection" in r) return { ok: false, ...r };
    const last = r.ops[r.ops.length - 1] as LoggedOp;
    // 追記の途中で落ちても自分の行と分かるよう、書く前に控える
    this.me.pending = r.ops.map((o) => o.hash);
    this.save();
    await this.writer.append(r.lines);
    this.me = { dev: this.me.dev, seq: last.seq, hash: last.hash, pending: [] };
    this.save();
    this.lockedIngest(r.ops, true);
    return { ok: true, ops: r.ops };
  }

  // ---- 受け取りの範囲と安定（§4.5） ----
  forkOf(dev: string): boolean {
    for (const l of this.byDev.get(dev)?.values() ?? []) if (l.length > 1) return true;
    return false;
  }
  /** 欠けなくつながっている最後の行 */
  private tip(dev: string): { seq: number; hash: string; op?: LoggedOp } {
    const f = this.base?.frontier[dev];
    let cur: { seq: number; hash: string; op?: LoggedOp } = { seq: f?.[0] ?? 0, hash: f?.[1] ?? GENESIS };
    const cached = this.tips.get(dev);
    if (cached && cached.seq >= cur.seq) cur = cached;
    const m = this.byDev.get(dev);
    if (!m) return cur;
    for (;;) {
      const next = m.get(cur.seq + 1)?.find((o) => o.prev === cur.hash);
      if (!next) break;
      cur = { seq: next.seq, hash: next.hash, op: next };
    }
    this.tips.set(dev, cur);
    return cur;
  }
  private readonly tips = new Map<string, { seq: number; hash: string; op?: LoggedOp }>();
  private seenNow(): Seen {
    const s: Seen = {};
    for (const dev of [...new Set([...this.byDev.keys(), ...Object.keys(this.base?.frontier ?? {})])].sort()) {
      if (dev === this.me.dev) continue;
      const t = this.tip(dev);
      if (t.seq) s[dev] = [t.seq, t.hash];
    }
    return s;
  }
  devices(): { dev: string; cut: number | null; rules: number; lastSeen: number; me: boolean }[] {
    return this.db.all<{ dev: string; cut_seq: number | null; max_rules: number; joined_op: string }>("SELECT * FROM devices ORDER BY joined_op").map((d) => ({
      dev: d.dev, cut: d.cut_seq, rules: d.max_rules, me: d.dev === this.me.dev,
      lastSeen: idTime(this.tip(d.dev).op?.id ?? this.base?.last ?? d.joined_op),
    }));
  }
  /** もう使わない端末を待たないようにする。受け取り済みの行までは有効（§4.6） */
  retire(dev: string): Promise<IssueResult> {
    return this.issue([{ type: "RETIRE_DEVICE", args: { dev, cut_seq: this.tip(dev).seq } }]);
  }
  activeDevices(): string[] {
    return this.db.all<{ dev: string }>("SELECT dev FROM devices WHERE cut_seq IS NULL ORDER BY dev").map((r) => r.dev);
  }
  private covered(op: LoggedOp, by: string): boolean {
    const t = this.tip(by);
    if (op.dev === by) return op.seq <= t.seq && (!this.forkOf(by) || this.descends(op, t.hash));
    // 自分がこれから発行する操作は、受け取り済みのどれよりも必ず後になる（HLC の更新規則）
    if (by === this.me.dev) return op.seq <= this.tip(op.dev).seq;
    const s = t.op?.seen[op.dev];
    return !!s && s[0] >= op.seq && (!this.forkOf(op.dev) || this.descends(op, s[1]));
  }
  /** 分岐したログでは、連番だけではどちらの行か分からないので連鎖をたどる */
  private descends(op: LoggedOp, tipHash: string): boolean {
    const m = this.byDev.get(op.dev);
    let cur = [...(m?.values() ?? [])].flat().find((o) => o.hash === tipHash);
    while (cur && cur.seq > op.seq) cur = m?.get(cur.seq - 1)?.find((o) => o.hash === cur?.prev);
    return cur?.hash === op.hash;
  }
  /** この操作の受領をまだ知らせていない稼働中の端末 */
  waitingFor(opId: string): string[] {
    const ops = this.byId.get(opId);
    if (!ops) return [];
    const i = this.ops.indexOf(ops[0] as LoggedOp);
    return this.activeDevices().filter((d) => !this.ops.slice(0, i + 1).every((o) => this.void(o) || this.covered(o, d)));
  }
  private void(o: LoggedOp): boolean {
    return o.seq > (this.cuts.get(o.dev) ?? Infinity);
  }
  /** これより古い操作がもう届かない範囲の、最後の位置（ops の添字の次） */
  stableIndex(): number {
    if (this.blocked) return 0;
    const active = this.activeDevices();
    let i = 0;
    while (i < this.ops.length && (this.void(this.ops[i] as LoggedOp) || active.every((d) => this.covered(this.ops[i] as LoggedOp, d)))) i++;
    return i;
  }
  /** 安定していて、今も採用されているか（§4.6） */
  status(opId: string): "unknown" | "waiting" | "adopted" | "rejected" {
    const rejected = !!this.db.get("SELECT 1 FROM rejected_ops WHERE op_id=?", opId);
    if (this.base && opId <= this.base.last) return rejected ? "rejected" : "adopted";
    const op = this.byId.get(opId)?.[0];
    if (!op) return "unknown";
    if (this.ops.indexOf(op) >= this.stableIndex()) return "waiting";
    return rejected ? "rejected" : "adopted";
  }
  /** 受け取ったことがあるか（§5.2） */
  received(opId: string): boolean {
    return this.byId.has(opId) || (!!this.base && opId <= this.base.last);
  }
  op(id: string): LoggedOp | undefined {
    return this.byId.get(id)?.[0];
  }

  // ---- 定期の処理 ----
  /** 他端末の操作を受け取って 24 時間、何も発行していなければ受領を知らせる */
  async ackIfDue(attest: string[] = []): Promise<boolean> {
    if (this.blocked || !this.joined) return false;
    const mine = this.tip(this.me.dev).op;
    const unseen = this.ops.filter((o) => o.type !== "ACK" && o.dev !== this.me.dev && !((mine?.seen[o.dev]?.[0] ?? 0) >= o.seq));
    const key = "ackSince";
    const since = this.env.local.get<number>(key);
    if (!attest.length) {
      if (!unseen.length) {
        if (since) this.env.local.set(key, 0);
        return false;
      }
      if (!since) {
        this.env.local.set(key, this.env.now());
        return false;
      }
      if (this.env.now() - since < ACK_DELAY) return false;
    }
    const r = await this.issue([{ type: "ACK", args: attest.length ? { rules: RULES, attest } : { rules: RULES } }]);
    if (r.ok) this.env.local.set(key, 0);
    return r.ok;
  }
  /** 安定した範囲が十分に溜まっていれば checkpoint を書く（§4.5） */
  async checkpoint(minOps = 2000): Promise<string | null> {
    return this.lock.run(async () => {
      const limit = this.env.now() - CHECKPOINT_MIN_AGE;
      let n = this.stableIndex();
      while (n > 0 && idTime((this.ops[n - 1] as LoggedOp).id) > limit) n--;
      if (n < Math.max(1, minOps)) return null;
      const c = this.checkpointAt(n);
      const path = `${CHECKPOINT_DIR}/${c.last}.json.${GENERATION}.zst`;
      if (!(await this.env.io.stat(path))) await this.env.io.write(path, compress(encodeCheckpoint(c)));
      return path;
    });
  }
  checkpointAt(n: number): Checkpoint {
    const s = [...this.snapshots].reverse().find((x) => x.index <= n) as Snapshot;
    const db = this.db.reopen(s.image);
    const r = new Reducer(db);
    for (let i = s.index; i < n; i++) r.apply(this.ops[i] as LoggedOp, this.cuts);
    const frontier: Seen = { ...(this.base?.frontier ?? {}) };
    for (const o of this.ops.slice(0, n)) if (!this.void(o) && o.seq > (frontier[o.dev]?.[0] ?? 0)) frontier[o.dev] = [o.seq, o.hash];
    const c = dump(db, (this.ops[n - 1] as LoggedOp).id, frontier);
    db.close();
    return c;
  }
  /** 自分のログのうち、30 日以上前から安定している checkpoint に含まれるセグメントを消す */
  async truncate(): Promise<string[]> {
    const names = (await this.env.io.list(CHECKPOINT_DIR)).files.filter((f) => f.endsWith(`.json.${GENERATION}.zst`)).sort();
    const seen = this.env.local.get<Record<string, number>>("checkpointSeen") ?? {};
    const next: Record<string, number> = {};
    for (const f of names) next[f] = seen[f] ?? this.env.now();
    this.env.local.set("checkpointSeen", next);
    const old = names.filter((f) => this.env.now() - (next[f] ?? 0) >= TRUNCATE_GRACE).pop();
    if (!old) return [];
    const raw = await this.env.io.read(`${CHECKPOINT_DIR}/${old}`);
    const bytes = raw && decompress(raw, 1 << 29);
    const c = bytes && decodeCheckpoint(bytes);
    const upto = c?.frontier[this.me.dev]?.[0];
    if (!c) return [];
    const removed: string[] = [];
    if (upto) {
      for (const f of (await this.env.io.list(`${LOG_DIR}/${this.me.dev}`)).files.filter((x) => /^\d{6}\.jsonl$/.test(x)).sort()) {
        if (Number(f.slice(0, 6)) >= this.writer.current) break;
        const path = `${LOG_DIR}/${this.me.dev}/${f}`;
        const data = await this.env.io.read(path);
        const lines = data ? fromUtf8(data).trimEnd().split("\n") : [];
        const parsed = lines.map((l) => decodeOp(l, this.me.dev));
        if (!parsed.every((p) => "op" in p && p.op.seq <= upto)) break;
        await this.env.io.remove(path);
        removed.push(path);
      }
    }
    for (const f of names) {
      if (f >= old) break;
      await this.env.io.remove(`${CHECKPOINT_DIR}/${f}`);
      removed.push(f);
    }
    return removed;
  }
  /** 複製される状態の指紋。同じ操作集合なら全端末で一致する */
  digest(): string {
    return canonical(dump(this.db, this.ops[this.applied - 1]?.id ?? this.base?.last ?? "", {}).tables);
  }
  close(): void {
    this.db.close();
  }
}
const order = (a: LoggedOp, b: LoggedOp): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0);
