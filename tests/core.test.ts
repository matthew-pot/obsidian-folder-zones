import { beforeAll, describe, expect, it } from "vitest";
import { Cas, MAX_CHUNK, split, type Manifest } from "../src/core/cas";
import { Hlc, idDev, idTime, isOpId } from "../src/core/hlc";
import { isInside, isSafePath, slugify, uniquePath } from "../src/core/paths";
import { canonical, crc32, derivedId, hash, isBlank, isUuid, utf8, uuid7 } from "../src/core/util";
import { compress, contentSize, decompress, loadZstd, novelty } from "../src/core/zstd";
import { lineDiff } from "../src/ui/diff";
import { MemIO, Rng } from "./helpers";

beforeAll(loadZstd);
const join = (l: Uint8Array[]): Uint8Array => Uint8Array.from(l.flatMap((x) => [...x]));

describe("圧縮と保存庫（§6）", () => {
  it("どの大きさでも元に戻り、上限を超えるものと壊れたものは拒む", () => {
    const rng = new Rng(1);
    for (const n of [0, 1, 255, 256, 65535, 65536, 65792]) {
      const d = rng.bytes(n);
      const c = compress(d);
      expect(contentSize(c)).toBe(n);
      expect(decompress(c, MAX_CHUNK * 2)).toEqual(d);
      if (n) expect(decompress(c, n - 1)).toBeNull();
    }
    expect(decompress(utf8("not a frame"), 100)).toBeNull();
  });
  it("分割は元に戻り、先頭に足しても後ろの塊は変わらない", () => {
    const d = new Rng(2).bytes(300_000);
    const a = split(d);
    expect(join(a)).toEqual(d);
    expect(Math.max(...a.map((x) => x.length))).toBeLessThanOrEqual(MAX_CHUNK);
    const known = new Set(a.map(hash));
    const b = split(join([utf8("a new first line\n"), d]));
    expect(b.filter((x) => !known.has(hash(x))).length).toBeLessThanOrEqual(2);
  });
  it("欠けた塊と壊れた塊を見分け、正しい競合コピーがあれば直す", async () => {
    const io = new MemIO();
    const cas = new Cas(io);
    const m: Manifest = { kind: "folder-zones-manifest", v: 1, obj: "x", path: "a.md", fm: {}, body: await cas.putContent(utf8("hello")) };
    const h = await cas.putManifest(m);
    expect((await cas.verify(h)).state).toBe("ok");
    const c = m.body.chunks[0] ?? "";
    const good = (await io.read(cas.path(c))) as Uint8Array;
    await io.write(cas.path(c), utf8("broken"));
    expect(await cas.verify(h)).toEqual({ state: "corrupt", bad: [c] });
    expect(await cas.getContent(m.body)).toBeNull();
    await io.write(cas.path(c).replace(".zst", " 2.zst"), good);
    expect((await cas.verify(h)).state).toBe("ok");
    expect(await io.read(cas.path(c))).toEqual(good);
    await cas.remove(c);
    expect((await cas.verify(h)).state).toBe("missing");
    await cas.remove(h);
    expect(await cas.reachable([h])).toBeNull();
  });
  it("写した文は新規性が低く、新しい文は高い", () => {
    const old = utf8("The fence needs two coats of paint before the first frost arrives in autumn. ".repeat(3));
    const copied = novelty(old.subarray(0, 150), old);
    const fresh = novelty(utf8("Quartz clocks drift by roughly half a second each day, which surprised everybody at the workshop meeting."), old);
    expect(copied).toBeLessThan(fresh);
    expect(fresh).toBeLessThanOrEqual(1);
    expect(novelty(utf8("short"), old)).toBe(1);
  });
});

describe("識別子と時計（§4.1）", () => {
  it("時計が戻っても桁があふれても、番号は必ず増える", () => {
    const c = new Hlc();
    const dev = "dev-00000001";
    let last = c.next(1_800_000_000_000, dev);
    for (let i = 0; i < 70_000; i++) {
      const id = c.next(1_700_000_000_000, dev);
      if (id <= last) throw new Error(`${id} <= ${last}`);
      last = id;
    }
    expect(isOpId(last)).toBe(true);
    expect(idDev(last)).toBe(dev);
    c.observe("1900000000000.0005.dev-00000002");
    const next = c.next(1_800_000_000_000, dev);
    expect(next > "1900000000000.0005.dev-00000002").toBe(true);
    expect(idTime(next)).toBe(1_900_000_000_000);
  });
  it("UUID は時刻順に並び、導いた識別子はどの端末でも同じになる", () => {
    expect(isUuid(uuid7(1))).toBe(true);
    expect(uuid7(1000) < uuid7(2000)).toBe(true);
    const a = derivedId("register", ["a.md", "h"]);
    expect(isUuid(a)).toBe(true);
    expect(derivedId("register", ["a.md", "h"])).toBe(a);
    expect(derivedId("duplicate", ["a.md", "h"])).not.toBe(a);
    expect(derivedId("register", ["a.md", "h"], (x) => x === a)).not.toBe(a);
  });
  it("鍵の順番が違っても、正規形は同じになる", () => {
    expect(canonical({ b: 1, a: [{ d: 2, c: "あ" }] })).toBe(canonical({ a: [{ c: "あ", d: 2 }], b: 1 }));
    expect(crc32("123456789").toLowerCase()).toContain("cbf43926");
    expect([isBlank("\u3000 \n"), isBlank("a"), isBlank(null)]).toEqual([true, false, true]);
  });
});

describe("パス（§2.1、§10.4）", () => {
  it("使えない文字を除き、長い名前は文字の途中で切らない", () => {
    expect(slugify("a/b: c?")).toBe("a-b- c-");
    expect(slugify(" .. ")).toBe("Untitled");
    const long = slugify("🌱".repeat(100));
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(200);
    expect(long).toMatch(/^(🌱)+$/u);
  });
  it("大文字小文字だけが違う名前とも衝突させない", () => {
    expect(uniquePath("Notes", "Bread", "md", (p) => ["notes/bread.md", "notes/bread-2.md"].includes(p))).toBe("Notes/Bread-3.md");
  });
  it("Vault の外や設定の中を指すパスを拒む", () => {
    for (const p of ["../a.md", "/a.md", "a/../../b", "C:/a", "a\\b", ".obsidian/app.json", ".OBSIDIAN/x", ".settings/app.json", "Notes/.hidden/a.md", "_folder-zones/oplog/x", "a//b", "", null]) expect(isSafePath(p)).toBe(false);
    expect(isSafePath("Notes/a.md")).toBe(true);
    expect([isInside("ab/c", "a"), isInside("a/c", "a")]).toEqual([false, true]);
  });
});

describe("差分の表示", () => {
  it("足した行と消した行を示し、同じなら何も出さない", () => {
    expect(lineDiff("a\nb", "a\nb")).toEqual([]);
    const d = lineDiff("a\nb\nc", "a\nB\nc");
    expect(d.filter((l) => l.kind !== " ").map((l) => l.kind + l.text)).toEqual(["-b", "+B"]);
    const far = lineDiff([..."abcdefghijklm"].join("\n"), [..."abcdefghijklM"].join("\n"));
    expect(far.some((l) => l.text === "⋯")).toBe(true);
    expect(far.length).toBeLessThan(8);
  });
});
