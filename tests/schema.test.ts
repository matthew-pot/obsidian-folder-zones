import { beforeEach, describe, expect, it } from "vitest";
import { DDL, TRIGGERS } from "../src/core/schema";
import { Db } from "../src/core/sqlite";

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const H = "x'" + "ab".repeat(32) + "'";
let db: Db;
beforeEach(async () => {
  db = await Db.open();
  db.exec(DDL + TRIGGERS);
});
const obj = (n: number, state: string, extra: Record<string, string> = {}): void => {
  const c = { obj_id: `'${id(n)}'`, title: "'t'", state: `'${state}'`, last_op: "'o'", ...extra };
  db.exec(`INSERT INTO objects(${Object.keys(c).join()}) VALUES (${Object.values(c).join()})`);
};
const edge = (a: number, b: number, rel: string): void => db.exec(`INSERT INTO edges VALUES ('${id(a)}','${id(b)}','${rel}','o')`);
const project = { lease_until: "1", exit_criteria: "'done'" };

describe("同梱の SQLite の上での制約", () => {
  it("FTS5 と contentless_delete を含む", () => {
    db.exec("CREATE VIRTUAL TABLE f USING fts5(x, content='', contentless_delete=1); INSERT INTO f(rowid,x) VALUES (1,'a'); DELETE FROM f WHERE rowid=1;");
    expect(db.all("SELECT rowid FROM f WHERE f MATCH 'a'")).toEqual([]);
  });
  it("終了条件が空白だけの PROJECT を拒む（全角空白も）", () => {
    expect(() => obj(1, "PROJECT")).toThrow(/project_invariants/);
    expect(() => obj(1, "PROJECT", { lease_until: "1", exit_criteria: "' \u3000 '" })).toThrow(/project_invariants/);
    obj(1, "PROJECT", project);
  });
  it("凍結の列は揃っていなければならない", () => {
    expect(() => obj(1, "ARCHIVE")).toThrow(/archive_invariants/);
    expect(() => obj(1, "AREA", { archived_from: "'AREA'", archived_at: "1", frozen_hash: H })).toThrow(/archive_invariants/);
    obj(1, "ARCHIVE", { archived_from: "'AREA'", archived_at: "1", frozen_hash: H });
  });
  it("廃棄の列の矛盾と、凍結していないスタブを拒む", () => {
    expect(() => obj(1, "INBOX", { discarded_at: "1" })).toThrow(/discard_invariants/);
    expect(() => obj(1, "INBOX", { purged_at: "1" })).toThrow(/discard_invariants/);
    expect(() => obj(1, "INBOX", { hydration: "'STUB'" })).toThrow(/stub_only_archive/);
  });
  it("端点の型・多重度・閉路", () => {
    obj(1, "PROJECT", project);
    obj(2, "AREA");
    obj(3, "AREA");
    obj(4, "RESOURCE");
    obj(5, "RESOURCE");
    obj(6, "MEMBER");
    obj(7, "RESOURCE", { kind: "'FOLDER'" });
    edge(1, 2, "GOVERNED_BY");
    expect(() => edge(1, 3, "GOVERNED_BY")).toThrow();
    expect(() => edge(2, 1, "GOVERNED_BY")).toThrow(/EDGE_TYPE/);
    expect(() => edge(6, 4, "PART_OF")).toThrow(/EDGE_TYPE/);
    expect(() => edge(4, 6, "DEPENDS_ON")).toThrow(/EDGE_TYPE/);
    edge(6, 7, "PART_OF");
    edge(4, 6, "DEPENDS_ON");
    edge(5, 4, "DEPENDS_ON");
    expect(() => edge(4, 5, "DEPENDS_ON")).toThrow(/DAG_CYCLE/);
    edge(4, 5, "FORKED_FROM"); // 種別が違えば閉路ではない
    expect(() => db.exec("UPDATE edges SET created_op='x'")).toThrow(/EDGES_IMMUTABLE/);
  });
});
