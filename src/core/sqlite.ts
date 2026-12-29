import init from "@sqlite.org/sqlite-wasm";
import wasm from "wasm:sqlite";
import { gunzipBase64 } from "./util";

export type Value = string | number | null | Uint8Array;
export type Row = Record<string, Value>;

interface Stmt {
  bind(v: Value[]): Stmt;
  step(): boolean;
  get(as: object): Row;
  reset(): Stmt;
  clearBindings(): Stmt;
  finalize(): void;
}
interface RawDb { pointer: number; prepare(sql: string): Stmt; exec(sql: string): void; close(): void; checkRc(rc: number): void }
interface Sqlite {
  oo1: { DB: new (name: string) => RawDb };
  capi: {
    sqlite3_js_db_export(p: number): Uint8Array;
    sqlite3_deserialize(p: number, schema: string, data: number, n: number, max: number, flags: number): number;
    SQLITE_DESERIALIZE_FREEONCLOSE: number;
    SQLITE_DESERIALIZE_RESIZEABLE: number;
  };
  wasm: { allocFromTypedArray(b: Uint8Array): number };
  version: { libVersion: string };
}

let loading: Promise<Sqlite> | null = null;
export function loadSqlite(): Promise<Sqlite> {
  return (loading ??= (async () => {
    const bytes = await gunzipBase64(wasm);
    const opts = {
      instantiateWasm: (imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) => {
        void WebAssembly.instantiate(bytes as BufferSource, imports).then((r) => done(r.instance, r.module));
        return {};
      },
      print: () => undefined,
      printErr: () => undefined,
    };
    // 制約違反は想定内で、Rejection として扱う。同じことを console に出させない
    const silent = () => undefined;
    const scope = globalThis as { sqlite3ApiConfig?: object };
    const before = scope.sqlite3ApiConfig;
    scope.sqlite3ApiConfig = { warn: silent, error: silent, log: silent, debug: silent };
    try {
      return (await (init as unknown as (o: object) => Promise<unknown>)(opts)) as Sqlite;
    } finally {
      scope.sqlite3ApiConfig = before;
    }
  })());
}

/** 文を使い回す薄い包み */
export class Db {
  private readonly raw: RawDb;
  private readonly cache = new Map<string, Stmt>();
  constructor(private readonly api: Sqlite, image?: Uint8Array) {
    this.raw = new api.oo1.DB(":memory:");
    if (image) {
      const p = api.wasm.allocFromTypedArray(image);
      const flags = api.capi.SQLITE_DESERIALIZE_FREEONCLOSE | api.capi.SQLITE_DESERIALIZE_RESIZEABLE;
      this.raw.checkRc(api.capi.sqlite3_deserialize(this.raw.pointer, "main", p, image.length, image.length, flags));
    }
  }
  static async open(image?: Uint8Array): Promise<Db> {
    return new Db(await loadSqlite(), image);
  }
  exec(sql: string): void {
    this.raw.exec(sql);
  }
  private stmt(sql: string): Stmt {
    let s = this.cache.get(sql);
    if (!s) this.cache.set(sql, (s = this.raw.prepare(sql)));
    return s;
  }
  all<T = Row>(sql: string, ...params: Value[]): T[] {
    const s = this.stmt(sql);
    const out: T[] = [];
    try {
      if (params.length) s.bind(params);
      while (s.step()) out.push(s.get({}) as T);
    } finally {
      this.release(s);
    }
    return out;
  }
  get<T = Row>(sql: string, ...params: Value[]): T | undefined {
    const s = this.stmt(sql);
    try {
      if (params.length) s.bind(params);
      return s.step() ? (s.get({}) as T) : undefined;
    } finally {
      this.release(s);
    }
  }
  run(sql: string, ...params: Value[]): void {
    this.get(sql, ...params);
  }
  private release(s: Stmt): void {
    try {
      s.reset();
    } catch {
      // 制約違反の後の reset は同じ誤りをもう一度返すだけ
    }
    s.clearBindings();
  }
  /** 同じ WASM の上に、保存しておいた像から新しい DB を開く */
  reopen(image: Uint8Array): Db {
    const db = new Db(this.api, image);
    db.exec("PRAGMA foreign_keys=ON");
    return db;
  }
  export(): Uint8Array {
    return this.api.capi.sqlite3_js_db_export(this.raw.pointer);
  }
  close(): void {
    for (const s of this.cache.values()) s.finalize();
    this.cache.clear();
    this.raw.close();
  }
}
