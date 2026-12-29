import { describe, expect, it } from "vitest";
import { checkInvariants, decodeCheckpoint, encodeCheckpoint } from "../src/core/checkpoint";
import { Engine, type Draft } from "../src/core/engine";
import { decodeOp, encodeOp, LOG_DIR } from "../src/core/oplog";
import { DAY, type LoggedOp, type Op, type State } from "../src/core/types";
import { fromUtf8, hash, utf8 } from "../src/core/util";
import { Clock, device, MemIO, MemLocal, must, newId, Rng, sync, type Dev } from "./helpers";

const lease = (c: Clock): number => c.t + 14 * DAY;
interface R { obj_id: string; state: State; kind: string; discarded_at: number | null; purged_at: number | null }
const objects = (e: Engine): R[] => e.db.all<R>("SELECT * FROM objects ORDER BY obj_id");

/** 乱数で操作を1つ選んで発行する。前提を満たさないものは発行されない */
async function step(d: Dev, rng: Rng): Promise<string | null> {
  const all = objects(d.e).filter((o) => o.purged_at === null);
  const o = all.length ? rng.pick(all) : null;
  const other = all.length ? rng.pick(all) : null;
  const proj = { lease_until: lease(d.clock), exit_criteria: "all checked" };
  const states = ["INBOX", "PROJECT", "AREA", "RESOURCE"] as const;
  const freeze = (): Draft => {
    const ms = d.e.db.all<{ id: string }>("SELECT e.src_id AS id FROM edges e JOIN objects x ON x.obj_id=e.src_id WHERE e.dst_id=? AND e.rel_type='PART_OF' AND x.discarded_at IS NULL", o?.obj_id ?? "");
    return { type: "FREEZE", obj: o?.obj_id, args: { frozen_hash: hash(o?.obj_id ?? ""), members: Object.fromEntries(ms.map((m) => [m.id, hash(m.id)])), pins: other ? [{ target: other.obj_id, hash: hash("p"), via: "EDGE", depth: 1 }] : [], outcome: o?.state === "PROJECT" ? rng.pick(["DONE", "DROPPED"] as const) : undefined } };
  };
  const make = (): Draft => {
    const folder = all.filter((x) => x.kind === "FOLDER" && x.state !== "MEMBER");
    const container = folder.length && rng.next() < 0.5 ? rng.pick(folder).obj_id : undefined;
    return { type: "CREATE", obj: newId(d.clock, rng), args: { kind: rng.next() < 0.35 ? "FOLDER" : "NOTE", state: rng.pick(states), title: "t", path: "t.md", ...proj, container } };
  };
  if (!o || !other || rng.next() < 0.2) {
    const r = await d.e.issue([make()]);
    return r.ok ? (r.ops[0]?.id ?? null) : null;
  }
  const obj = o.obj_id;
  const dst = other.obj_id;
  const table: (() => Draft)[] = [
    () => ({ type: "TRANSITION", obj, args: { to: rng.pick(states), ...proj } }),
    () => ({ type: "PLACE", obj, args: { to: rng.next() < 0.7 ? dst : null, state: rng.pick(states), ...proj } }),
    () => ({ type: "LINK_ADD", obj, args: { dst, rel: "DEPENDS_ON" } }),
    () => ({ type: "LINK_ADD", obj, args: { dst, rel: "DEPENDS_ON" } }),
    () => ({ type: "LINK_ADD", obj, args: { dst, rel: "GOVERNED_BY" } }),
    () => ({ type: "LINK_ADD", obj, args: { dst, rel: "FORKED_FROM", base: hash("b") } }),
    () => ({ type: "LINK_REMOVE", obj, args: { dst, rel: "DEPENDS_ON" } }),
    () => ({ type: "SET_ATTR", obj, args: { title: `t${rng.int(9)}`, lease_until: lease(d.clock) + rng.int(9), renew: true } }),
    freeze, freeze,
    () => ({ type: "UNFREEZE", obj, args: { to: rng.pick(states), ...proj } }),
    () => ({ type: "DEHYDRATE", obj, args: {} }),
    () => ({ type: "REHYDRATE", obj, args: {} }),
    () => ({ type: "EDIT_SUMMARY", obj, args: { amount: 1 + rng.int(500) } }),
    () => ({ type: "DISCARD", obj, args: {} }),
    () => ({ type: "RESTORE", obj, args: {} }),
    () => ({ type: "PURGE", obj, args: { erase: rng.next() < 0.5 } }),
    () => ({ type: "MERGE_BACK", obj, args: { base: hash("c") } }),
  ];
  const r = await d.e.issue([rng.pick(table)()]);
  return r.ok ? (r.ops[0]?.id ?? null) : null;
}
const allOps = (d: Dev): LoggedOp[] => [...d.e.ops];
async function replay(ops: LoggedOp[], rng: Rng, clock: Clock): Promise<Engine> {
  const x = await device(clock, rng);
  for (let i = 0; i < ops.length; ) {
    const n = 1 + rng.int(12);
    await x.e.ingest(ops.slice(i, i + n));
    i += n;
  }
  return x.e;
}
const shuffle = <T>(a: T[], rng: Rng): T[] => {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [b[i], b[j]] = [b[j] as T, b[i] as T];
  }
  return b;
};
/** 廃棄中でないものと廃棄中のものを結ぶ関係が、戻した後に残っていないか（§13.14 の 9） */
const orphanEdges = (e: Engine): number =>
  Number(e.db.get<{ n: number }>(`SELECT count(*) AS n FROM edges x JOIN objects s ON s.obj_id=x.src_id JOIN objects d ON d.obj_id=x.dst_id
    WHERE x.rel_type='DEPENDS_ON' AND s.discarded_at IS NULL AND s.state<>'ARCHIVE' AND d.discarded_at IS NOT NULL`)?.n);

describe("複数端末の模擬", () => {
  for (let seed = 1; seed <= 24; seed++) {
    it(`収束・不変条件・届く順序・checkpoint（種 ${seed}）`, async () => {
      const rng = new Rng(seed);
      const base = new Clock();
      const clocks = [base, new Clock(rng.int(7_200_000) - 3_600_000), new Clock(rng.int(600_000))];
      const ds = await Promise.all(clocks.map((c) => device(c, rng)));
      for (let i = 0; i < 180; i++) {
        const dt = rng.int(6 * 3_600_000);
        clocks.forEach((c) => (c.t += dt));
        await step(rng.pick(ds), rng);
        if (rng.next() < 0.15) {
          const [a, b] = shuffle(ds, rng) as [Dev, Dev];
          a.io.syncTo(b.io);
          await b.e.poll();
        }
      }
      await sync(...ds);
      const want = ds[0]?.e.digest();
      for (const d of ds) {
        expect(d.e.digest()).toBe(want);
        expect(checkInvariants(d.e.db)).toEqual([]);
      }
      const e = (ds[0] as Dev).e;
      expect(orphanEdges(e)).toBe(0);
      // 11: 届く順序の入れ替えと重複、13: 時計の違い
      const ops = allOps(ds[0] as Dev);
      const other = await replay(shuffle([...ops, ...ops.slice(0, 40)], rng), rng, new Clock(-400 * DAY));
      expect(other.digest()).toBe(want);
      // 12: 途中の checkpoint から読み直しても同じ
      const n = 1 + rng.int(ops.length - 1);
      const c1 = encodeCheckpoint(e.checkpointAt(n));
      expect(hash(encodeCheckpoint(other.checkpointAt(n)))).toBe(hash(c1));
      expect(decodeCheckpoint(c1)?.last).toBe(ops[n - 1]?.id);
    });
  }

  it("受領の通知は止まり、全操作が安定する", async () => {
    const rng = new Rng(7);
    const c = new Clock();
    const ds = await Promise.all([1, 2, 3].map(() => device(c, rng)));
    const op = await must((ds[0] as Dev).e, { type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: "a", path: "a.md" } });
    for (const d of ds.slice(1)) await must(d.e, { type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: "b", path: "b.md" } });
    await sync(...ds);
    expect((ds[0] as Dev).e.status(op)).toBe("waiting");
    let acks = 0;
    for (let day = 0; day < 12; day++) {
      c.t += DAY + 1;
      for (const d of ds) if (await d.e.ackIfDue()) acks++;
      await sync(...ds);
    }
    expect(acks).toBeLessThanOrEqual(3);
    for (const d of ds) expect(d.e.status(op)).toBe("adopted");
  });

  it("戻す操作が先に確定していた完全削除は、安定した時点で棄却と分かる", async () => {
    const rng = new Rng(8);
    const c = new Clock();
    const a = await device(c, rng);
    const b = await device(c, rng);
    const x = newId(c, rng);
    await must(a.e, { type: "CREATE", obj: x, args: { kind: "NOTE", state: "INBOX", title: "a", path: "a.md" } });
    await must(b.e, { type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: "b", path: "b.md" } });
    await sync(a, b);
    await must(a.e, { type: "DISCARD", obj: x, args: {} });
    await sync(a, b);
    c.t += 10;
    await must(b.e, { type: "RESTORE", obj: x, args: {} });
    c.t += 10;
    const purge = await must(a.e, { type: "PURGE", obj: x, args: {} });
    expect(a.e.status(purge)).toBe("waiting");
    expect(a.e.waitingFor(purge)).toEqual([b.e.dev]);
    await sync(a, b);
    c.t += 1000;
    await must(b.e, { type: "ACK", args: { rules: 1 } });
    await sync(a, b);
    expect(a.e.status(purge)).toBe("rejected");
  });

  it("端末が1台なら、発行と同時に安定する", async () => {
    const rng = new Rng(9);
    const c = new Clock();
    const a = await device(c, rng);
    const op = await must(a.e, { type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: "a", path: "a.md" } });
    expect(a.e.status(op)).toBe("adopted");
  });
});

describe("取り消し（§11.5 の 14）", () => {
  it("外れた関係も戻り、取り消しを含まない場合と同じ状態になる", async () => {
    const rng = new Rng(3);
    const c = new Clock();
    const { e } = await device(c, rng);
    const [area, res, prj] = [newId(c, rng), newId(c, rng), newId(c, rng)];
    const mk = (obj: string, state: "AREA" | "RESOURCE" | "PROJECT"): Draft => ({ type: "CREATE", obj, args: { kind: "NOTE", state, title: "x", path: "x.md", lease_until: lease(c), exit_criteria: "ok" } });
    await must(e, mk(area, "AREA"), mk(res, "RESOURCE"), mk(prj, "PROJECT"));
    await must(e, { type: "LINK_ADD", obj: prj, args: { dst: area, rel: "GOVERNED_BY" } }, { type: "LINK_ADD", obj: prj, args: { dst: res, rel: "DEPENDS_ON" } });
    const view = (): unknown => [e.db.all("SELECT obj_id,state,lease_until,exit_criteria FROM objects ORDER BY 1"), e.db.all("SELECT src_id,dst_id,rel_type FROM edges ORDER BY 1,2,3"), e.db.all("SELECT * FROM project_spells")];
    const before = view();
    c.t += 5000;
    const t = await must(e, { type: "TRANSITION", obj: prj, args: { to: "INBOX" } });
    expect(e.db.all("SELECT * FROM edges")).toHaveLength(0);
    await must(e, { type: "TRANSITION", obj: prj, args: { to: "PROJECT", undo_of: t } });
    expect(view()).toEqual(before);
    const f = await must(e, { type: "FREEZE", obj: prj, args: { frozen_hash: hash("x"), members: {}, pins: [], outcome: "DONE" } });
    await must(e, { type: "UNFREEZE", obj: prj, args: { to: "PROJECT", undo_of: f } });
    expect(view()).toEqual(before);
    // 90 日を過ぎた取り消しは、関係までは戻さない
    const t2 = await must(e, { type: "TRANSITION", obj: prj, args: { to: "INBOX" } });
    c.t += 91 * DAY;
    await must(e, { type: "TRANSITION", obj: prj, args: { to: "PROJECT", undo_of: t2 } });
    expect(e.db.all("SELECT * FROM edges")).toHaveLength(0);
  });
});

describe("ログ（§11.2 の 3）", () => {
  it("途中で切れた最終行は、完全に届くまで読み飛ばす", async () => {
    const rng = new Rng(4);
    const c = new Clock();
    const a = await device(c, rng);
    await must(a.e, { type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: "あ", path: "a.md" } });
    const path = `${LOG_DIR}/${a.e.dev}/000001.jsonl`;
    const full = (await a.io.read(path)) as Uint8Array;
    const io = new MemIO();
    await io.write(`_folder-zones/FORMAT`, utf8("2"));
    await io.write(path, full.slice(0, full.length - 40));
    const b = await device(c, rng, io);
    expect(objects(b.e)).toHaveLength(0);
    await io.write(path, full);
    await b.e.poll();
    expect(objects(b.e)).toHaveLength(1);
  });
  it("改変した行、置き場所と dev の違う行は適用しない", async () => {
    const rng = new Rng(5);
    const c = new Clock();
    const a = await device(c, rng);
    await must(a.e, { type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: "abc", path: "a.md" } });
    const line = fromUtf8((await a.io.read(`${LOG_DIR}/${a.e.dev}/000001.jsonl`)) as Uint8Array).trim().split("\n")[1] ?? "";
    expect(decodeOp(line, a.e.dev)).toHaveProperty("op");
    expect(decodeOp(line.replace("abc", "abd"), a.e.dev)).toEqual({ error: "TORN" });
    expect(decodeOp(line, "dev-00000000")).toEqual({ error: "BAD" });
  });
  it("Vault を複製した端末は、新しい ID に切り替える", async () => {
    const rng = new Rng(6);
    const c = new Clock();
    const a = await device(c, rng);
    const mk = (): Draft => ({ type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: "a", path: "a.md" } });
    await must(a.e, mk());
    // 端末ローカルの控えまで複製された場合：どちらも同じ seq を書き、分岐してから気づく
    const io = new MemIO();
    a.io.syncTo(io);
    const local = new MemLocal();
    local.m = new Map(a.local.m);
    const b = await device(c, rng, io, local);
    expect(b.e.dev).toBe(a.e.dev);
    c.t += 5;
    await must(a.e, mk());
    const mine = fromUtf8((await a.io.read(`${LOG_DIR}/${a.e.dev}/000001.jsonl`)) as Uint8Array);
    // 自分が書いた覚えのない行がある → 起動時に切り替える
    await io.write(`${LOG_DIR}/${a.e.dev}/000001.jsonl`, utf8(mine));
    const b2 = await device(c, rng, io, local);
    expect(b2.e.dev).not.toBe(a.e.dev);
    expect(objects(b2.e)).toHaveLength(2);
  });
  it("追記の途中で落ちても、自分の行だと分かる", async () => {
    const rng = new Rng(16);
    const c = new Clock();
    const a = await device(c, rng);
    const mk = (): Draft => ({ type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: "a", path: "a.md" } });
    await must(a.e, mk());
    const set = a.local.set.bind(a.local);
    let n = 0;
    a.local.set = (k, v) => {
      if (k === "device" && ++n > 1) throw new Error("crash");
      set(k, v);
    };
    await expect(a.e.issue([mk(), mk()])).rejects.toThrow("crash");
    a.local.set = set;
    const again = await device(c, rng, a.io, a.local);
    expect(again.e.dev).toBe(a.e.dev);
    expect(objects(again.e)).toHaveLength(3);
  });
});

describe("規則の版と端末の退役（§4.5、§4.7）", () => {
  it("知らない種別の操作の手前で止まり、発行もしない（§11.5 の 16）", async () => {
    const rng = new Rng(10);
    const c = new Clock();
    const a = await device(c, rng);
    const b = await device(c, rng);
    const x = newId(c, rng);
    await must(a.e, { type: "CREATE", obj: x, args: { kind: "NOTE", state: "INBOX", title: "a", path: "a.md" } });
    const last = a.e.ops[a.e.ops.length - 1] as LoggedOp;
    const line = encodeOp({ v: 2, id: last.id.replace(/^(\d{13})/, String(c.t + 1)), dev: a.e.dev, seq: last.seq + 1, type: "FUTURE", args: {}, seen: {}, prev: last.hash } as unknown as Op);
    const future = decodeOp(line, a.e.dev);
    if (!("op" in future)) throw new Error("bad");
    await b.e.ingest([...a.e.ops, future.op]);
    expect(b.e.blocked).toBe(future.op.id);
    expect(objects(b.e)).toHaveLength(1);
    const r = await b.e.issue([{ type: "DISCARD", obj: x, args: {} }]);
    expect(r.ok).toBe(false);
    expect(b.e.ops.some((o) => o.type === "DISCARD")).toBe(false);
  });
  it("cut_seq より後の操作は、届いた時期によらず無効になる", async () => {
    const rng = new Rng(11);
    const c = new Clock();
    const [a, b, d] = await Promise.all([1, 2, 3].map(() => device(c, rng))) as [Dev, Dev, Dev];
    const mk = (t: string): Draft => ({ type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: t, path: "a.md" } });
    await must(a.e, mk("a"));
    await must(b.e, mk("b"));
    await must(d.e, mk("d"));
    await sync(a, b, d);
    const cut = Math.max(...b.e.ops.filter((o) => o.dev === b.e.dev).map((o) => o.seq));
    c.t += 5;
    await must(b.e, mk("b2"));
    b.io.syncTo(d.io);
    await d.e.poll();
    c.t += 5;
    await must(a.e, { type: "RETIRE_DEVICE", args: { dev: b.e.dev, cut_seq: cut } });
    const old = b.e.dev;
    await sync(a, b, d);
    await sync(a, b, d);
    expect(new Set([a, b, d].map((x) => x.e.digest())).size).toBe(1);
    expect(objects(a.e)).toHaveLength(3);
    expect(b.e.dev).not.toBe(old);
  });
  it("安定した checkpoint を書いて切り詰めても、読み直した状態は同じ（§11.5 の 12）", async () => {
    const rng = new Rng(12);
    const c = new Clock();
    const a = await device(c, rng);
    for (let i = 0; i < 300; i++) {
      c.t += rng.int(3_600_000);
      await step(a, rng);
    }
    c.t += 8 * DAY;
    const path = await a.e.checkpoint(10);
    expect(path).toBeTruthy();
    const want = a.e.digest();
    const again = await device(c, rng, a.io, a.local);
    expect(again.e.ops).toHaveLength(0);
    expect(again.e.digest()).toBe(want);
    expect(again.e.dev).toBe(a.e.dev);
    await must(again.e, { type: "CREATE", obj: newId(c, rng), args: { kind: "NOTE", state: "INBOX", title: "z", path: "z.md" } });
    // 新しい端末は checkpoint とログの残りだけで同じ状態になる
    const io = new MemIO();
    a.io.syncTo(io);
    const b = await device(c, rng, io);
    expect(objects(b.e).length).toBe(objects(again.e).length);
  });
  it("壊れた checkpoint は使わない", async () => {
    const rng = new Rng(13);
    const c = new Clock();
    const a = await device(c, rng);
    for (let i = 0; i < 60; i++) await step(a, rng);
    c.t += 8 * DAY;
    const path = (await a.e.checkpoint(5)) as string;
    const want = a.e.digest();
    const raw = (await a.io.read(path)) as Uint8Array;
    raw[raw.length >> 1] = (raw[raw.length >> 1] ?? 0) ^ 255;
    await a.io.write(path, raw);
    const b = await device(c, rng, a.io, a.local);
    expect(b.e.digest()).toBe(want);
  });
});
