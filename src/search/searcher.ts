import { splitNote, tagsOf, listOf } from "../core/note";
import { isNote } from "../core/files";
import { basename, extname, stem } from "../core/paths";
import { Db } from "../core/sqlite";
import { DAY, type Obj, type ZoneState } from "../core/types";
import { fromUtf8 } from "../core/util";
import type { Item, Zones } from "../service/zones";
import { parseQuery, type Query } from "./query";
import { activation, CONTEXT, order, spread, teamDraft, verdict, type Candidate } from "./rank";
import { fold, indexText, matchExpr } from "./tokenize";

export interface BlobStore { get(key: string): Promise<Uint8Array | null>; set(key: string, v: Uint8Array): Promise<void> }
export interface Hit { key: string; item: Item; /** 凍結時の版で見つかったとき、そのマニフェスト */ hash?: string }
const VERSION = "2";
const LIMIT = 1000;
const MAX_TEXT = 400_000;
const DDL = `CREATE TABLE docs (n INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, mark TEXT NOT NULL, names TEXT NOT NULL);
CREATE VIRTUAL TABLE fts USING fts5(title, body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0');
CREATE TABLE info (v TEXT NOT NULL);`;

/** 検索用の派生索引。消えても作り直せるので、端末の中にだけ置く */
export class Searcher {
  private db: Db | null = null;
  private dirty = false;
  private running: Promise<void> | null = null;
  private again = false;
  progress = { done: 0, total: 0 };
  private last: { teams: Map<string, "A" | "B">; done: boolean } | null = null;
  constructor(private readonly z: Zones, private readonly blobs: BlobStore, private readonly pause: () => Promise<void> = () => new Promise((r) => window.setTimeout(r))) {}

  async open(): Promise<void> {
    const image = await this.blobs.get("search").catch(() => null);
    if (image) {
      try {
        const db = await Db.open(image);
        if (db.get<{ v: string }>("SELECT v FROM info")?.v === VERSION) this.db = db;
        else db.close();
      } catch {
        // 壊れた索引は作り直す
      }
    }
    if (!this.db) {
      this.db = await Db.open();
      this.db.exec(DDL);
      this.db.run("INSERT INTO info VALUES (?)", VERSION);
    }
  }
  close(): void {
    this.db?.close();
    this.db = null;
  }
  /** 変わったものだけを索引に入れ直す。画面を止めないよう、少しずつ進める */
  sync(slice = 12): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.pass(slice);
      } while (this.again && this.db);
    })().finally(() => (this.running = null));
    return this.running;
  }
  private async pass(slice: number): Promise<void> {
    const db = this.db;
    if (!db) return;
    const z = this.z;
    const have = new Map(db.all<{ key: string; mark: string }>("SELECT key, mark FROM docs").map((r) => [r.key, r.mark]));
    const want = new Map<string, { mark: string; load: () => Promise<{ names: string[]; body: string; tags: string[] }> }>();
    for (const f of z.host.list()) {
      const at = z.scope(f.path, f.folder).at;
      if (at === "unmanaged" || at === "transparent") continue;
      const md = !f.folder && extname(f.path) === "md";
      const o = f.folder ? null : z.objAt(f.path);
      if (o?.state === "ARCHIVE" && o.frozen_hash) continue;
      if (f.folder && z.folderObj(f.path)) continue;
      want.set(`n:${f.path}`, {
        mark: f.folder ? "folder" : `${f.mtime}/${f.size}/${o?.title ?? ""}`,
        load: async () => {
          if (!md) return { names: [basename(f.path)], body: "", tags: [] };
          const fm = z.host.fm(f.path);
          const body = fromUtf8(splitNote(await z.host.read(f.path)).body);
          return { names: [o?.title ?? "", stem(f.path), ...listOf(fm?.aliases)], body, tags: tagsOf(fm?.tags) };
        },
      });
    }
    const versions = new Set([...z.model.snapshots().filter((s) => !s.erased).flatMap((s) => [s.hash, ...z.model.pins(s.op).map((p) => p.hash)])]);
    for (const h of versions) {
      want.set(`a:${h}`, {
        mark: "fixed",
        load: async () => {
          const m = await z.manifest(h);
          if (m && !isNote(m.path)) return { names: [z.model.get(m.obj)?.title ?? "", basename(m.path)], body: "", tags: [] };
          const body = m && (await z.cas.getContent(m.body));
          if (!m || !body) throw new Error("not here yet");
          return { names: [z.model.get(m.obj)?.title ?? "", stem(m.path), ...listOf(m.fm.aliases)], body: fromUtf8(body), tags: tagsOf(m.fm.tags) };
        },
      });
    }
    for (const key of have.keys()) if (!want.has(key)) this.remove(key);
    const todo = [...want].filter(([k, v]) => have.get(k) !== v.mark);
    this.progress = { done: 0, total: todo.length };
    let t = Date.now();
    for (const [key, w] of todo) {
      try {
        const d = await w.load();
        if (!this.db) return;
        this.put(key, w.mark, d.names.filter(Boolean), d.body, d.tags);
      } catch {
        // 読めなかったものは次の回でもう一度試す
      }
      this.progress.done++;
      if (Date.now() - t > slice) {
        await this.pause();
        t = Date.now();
        if (!this.db) return;
      }
    }
  }
  private put(key: string, mark: string, names: string[], body: string, tags: string[]): void {
    const db = this.db;
    if (!db) return;
    this.remove(key);
    db.run("INSERT INTO docs(key, mark, names) VALUES (?,?,?)", key, mark, `\n${[...new Set(names.map((x) => fold(x).trim()))].join("\n")}\n`);
    const n = db.get<{ n: number }>("SELECT n FROM docs WHERE key=?", key)?.n ?? 0;
    db.run("INSERT INTO fts(rowid, title, body) VALUES (?,?,?)", n, indexText([...new Set(names), ...tags].join(" / ")), indexText(body.slice(0, MAX_TEXT)));
    this.dirty = true;
  }
  private remove(key: string): void {
    const n = this.db?.get<{ n: number }>("SELECT n FROM docs WHERE key=?", key)?.n;
    if (n === undefined) return;
    this.db?.run("DELETE FROM fts WHERE rowid=?", n);
    this.db?.run("DELETE FROM docs WHERE n=?", n);
    this.dirty = true;
  }
  async save(): Promise<void> {
    if (!this.dirty || !this.db || this.running) return;
    this.dirty = false;
    await this.blobs.set("search", this.db.export()).catch(() => (this.dirty = true));
  }

  /** context は、いま開いているノートのパス */
  search(input: string, context: string | null, limit = 100): { query: Query; hits: Hit[] } {
    const query = parseQuery(input);
    const db = this.db;
    if (!db) return { query, hits: [] };
    const expr = matchExpr(query.text);
    const found = new Map<string, { rank: number | null; exact: boolean }>();
    const only = query.asOf === null ? null : this.versionsAt(query.asOf);
    if (!expr) {
      if (!query.trash && !query.states.length && !query.archive && !only) return { query, hits: [] };
      db.all<{ key: string }>("SELECT key FROM docs ORDER BY key").forEach((r, i) => found.set(r.key, { rank: i + 1, exact: false }));
    } else {
      const filter = only ? " AND d.key IN (SELECT value FROM json_each(?2))" : "";
      // 状態で絞るのは後なので、先に件数で切ると、条件に合うものを落とす
      const cap = query.states.length ? -1 : LIMIT;
      db.all<{ key: string }>(`SELECT d.key FROM fts JOIN docs d ON d.n=fts.rowid WHERE fts MATCH ?1${filter} ORDER BY bm25(fts, 5.0, 1.0) LIMIT ${cap}`, ...(only ? [expr, JSON.stringify([...only.keys()])] : [expr]))
        .forEach((r, i) => found.set(r.key, { rank: i + 1, exact: false }));
      const name = fold(query.text).trim();
      for (const r of db.all<{ key: string }>("SELECT key FROM docs WHERE instr(names, ?)>0", `\n${name}\n`)) found.set(r.key, { rank: found.get(r.key)?.rank ?? null, exact: true });
    }
    const hits = new Map<string, Hit>();
    const cs: Candidate[] = [];
    const near = this.nearness(context);
    for (const [key, f] of found) {
      const hit = only ? this.oldHit(key, only) : this.hit(key, query);
      if (!hit) continue;
      const state: ZoneState = only ? "ARCHIVE" : hit.item.obj?.effective ?? hit.item.state;
      if (query.states.length && !query.states.includes(only ? hit.item.state : state)) continue;
      hits.set(key, hit);
      cs.push({ key, ...f, state, near: only ? 0 : near.base(hit.item) });
    }
    let keys = order(cs);
    this.last = null;
    const s = this.z.settings.signals;
    if ((s.recency || s.spread) && !only) {
      const other = order(cs.map((c) => ({ ...c, near: near.trial(hits.get(c.key)?.item as Item, c.near) })));
      if (s.compare) {
        const d = teamDraft(keys, other, `${fold(query.text)}/${new Date(this.z.host.now()).toDateString()}`);
        keys = d.keys;
        this.last = { teams: d.team, done: false };
      } else keys = other;
    }
    return { query, hits: keys.slice(0, limit).flatMap((k) => hits.get(k) ?? []) };
  }
  private hit(key: string, q: Query): Hit | null {
    const z = this.z;
    if (key.startsWith("a:")) {
      if (!q.archive) return null;
      const h = key.slice(2);
      const o = this.frozen().get(h);
      return o && this.shown(o, q) ? { key, item: z.itemOf(o), hash: h } : null;
    }
    const path = key.slice(2);
    const o = z.objAt(path);
    if (o && (o.effective === "ARCHIVE" && !q.archive || !this.shown(o, q))) return null;
    const item = z.itemAt(path);
    return item ? { key, item } : null;
  }
  private shown = (o: Obj, q: Query): boolean => o.purged_at === null && (o.discarded_at === null || q.trash);
  private frozen(): Map<string, Obj> {
    const out = new Map<string, Obj>();
    for (const o of this.z.model.objs.values()) if (o.state === "ARCHIVE" && o.frozen_hash) out.set(o.frozen_hash, o);
    return out;
  }
  /** その時点までに凍結された版と、それがピン留めした版 */
  private versionsAt(t: number): Map<string, { obj: string; at: number }> {
    const out = new Map<string, { obj: string; at: number }>();
    for (const s of this.z.model.snapshots()) {
      if (s.at > t || s.erased) continue;
      out.set(`a:${s.hash}`, { obj: s.obj, at: s.at });
      for (const p of this.z.model.pins(s.op)) if (!out.has(`a:${p.hash}`)) out.set(`a:${p.hash}`, { obj: p.target, at: s.at });
    }
    return out;
  }
  private oldHit(key: string, only: Map<string, { obj: string; at: number }>): Hit | null {
    const v = only.get(key);
    const o = v && this.z.model.get(v.obj);
    return o && o.purged_at === null ? { key, item: this.z.itemOf(o), hash: key.slice(2) } : null;
  }
  private nearness(context: string | null): { base: (i: Item) => number; trial: (i: Item, base: number) => number } {
    const m = this.z.model;
    const here = context ? this.z.objAt(context) : null;
    const home = here ? (here.container ?? here.id) : null;
    const around = (id: string): string[] => [...m.targets(id, "DEPENDS_ON"), ...m.targets(id, "GOVERNED_BY"), ...m.sources(id, "DEPENDS_ON"), ...m.sources(id, "GOVERNED_BY")].map((o) => o.id);
    const one = new Set(home ? [home, ...m.targets(home, "DEPENDS_ON"), ...m.targets(home, "GOVERNED_BY")].map((x) => (typeof x === "string" ? x : x.id)) : []);
    const root = (i: Item): string => i.obj?.container ?? i.obj?.id ?? "";
    const s = this.z.settings.signals;
    const p = s.spread && home ? spread([home], (id) => [...around(id), ...m.members(id).map((o) => o.id), ...(m.get(id)?.container ? [m.get(id)?.container ?? ""] : [])]) : null;
    const top = p ? Math.max(...p.values()) : 1;
    const opens = this.opens();
    const now = this.z.host.now();
    return {
      base: (i) => (home && one.has(root(i)) ? CONTEXT : 0),
      trial: (i, base) => {
        const a = p ? CONTEXT * Math.min(1, Math.sqrt((p.get(i.obj?.id ?? "") ?? p.get(root(i)) ?? 0) / top)) : base;
        const b = s.recency ? CONTEXT / (1 + Math.exp(-activation(opens[i.obj?.id ?? i.path] ?? [], now))) : 0;
        return a + b;
      },
    };
  }

  // ---- 端末の中だけの利用記録 ----
  private opens(): Record<string, number[]> {
    return this.z.env.bulk.get<Record<string, number[]>>("opens") ?? {};
  }
  noteOpened(path: string): void {
    if (!this.z.settings.signals.recency) return;
    const key = this.z.objAt(path)?.id ?? path;
    const all = this.opens();
    const now = this.z.host.now();
    all[key] = [...(all[key] ?? []), now].slice(-20);
    for (const [k, l] of Object.entries(all)) if (now - (l[l.length - 1] ?? 0) > 180 * DAY) delete all[k];
    this.z.env.bulk.set("opens", all);
  }
  /** 比較中なら、どちらの方式の結果が開かれたかを数える。1回の検索で1票 */
  picked(key: string): void {
    const t = this.last?.teams.get(key);
    if (!t || !this.last || this.last.done) return;
    this.last.done = true;
    const c = this.tally();
    if (c.A + c.B < 90) this.z.env.bulk.set("compare", { ...c, [t]: c[t] + 1 });
  }
  tally(): { A: number; B: number } {
    return this.z.env.bulk.get<{ A: number; B: number }>("compare") ?? { A: 0, B: 0 };
  }
  verdict(): ReturnType<typeof verdict> {
    const c = this.tally();
    return verdict(c.A, c.B);
  }
}
