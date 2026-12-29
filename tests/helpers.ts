import { Engine, type Draft } from "../src/core/engine";
import type { LocalStore, StoreIO } from "../src/core/io";
import { fromUtf8, utf8, uuid7 } from "../src/core/util";

/** 種から同じ列を作る乱数（失敗を再現できるように） */
export class Rng {
  constructor(private s: number) {}
  next(): number {
    this.s = (this.s + 0x6d2b79f5) | 0;
    let t = Math.imul(this.s ^ (this.s >>> 15), 1 | this.s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  pick<T>(a: readonly T[]): T {
    return a[this.int(a.length)] as T;
  }
  bytes(n: number): Uint8Array {
    return Uint8Array.from({ length: n }, () => this.int(256));
  }
}
export class MemIO implements StoreIO {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  private tick = 1;
  async read(p: string): Promise<Uint8Array | null> {
    return this.files.get(p)?.data ?? null;
  }
  async write(p: string, data: Uint8Array): Promise<void> {
    this.files.set(p, { data: data.slice(), mtime: this.tick++ });
  }
  async append(p: string, text: string): Promise<void> {
    await this.write(p, utf8(fromUtf8(this.files.get(p)?.data ?? new Uint8Array()) + text));
  }
  async remove(p: string): Promise<void> {
    this.files.delete(p);
  }
  async list(dir: string): Promise<{ files: string[]; folders: string[] }> {
    const files: string[] = [];
    const folders = new Set<string>();
    for (const p of this.files.keys()) {
      if (!p.startsWith(dir + "/")) continue;
      const rest = p.slice(dir.length + 1);
      if (rest.includes("/")) folders.add(rest.slice(0, rest.indexOf("/")));
      else files.push(rest);
    }
    return { files, folders: [...folders] };
  }
  async stat(p: string): Promise<{ size: number; mtime: number } | null> {
    const f = this.files.get(p);
    return f ? { size: f.data.length, mtime: f.mtime } : null;
  }
  /** 片方向の同期：相手に無いものと、自分の側が長いログを写す */
  syncTo(o: MemIO): void {
    for (const [p, f] of this.files) {
      const x = o.files.get(p);
      if (!x || (p.endsWith(".jsonl") && x.data.length < f.data.length)) o.files.set(p, { data: f.data, mtime: o.tick++ });
    }
  }
}
export class MemLocal implements LocalStore {
  m = new Map<string, string>();
  get<T>(k: string): T | null {
    const v = this.m.get(k);
    return v === undefined ? null : (JSON.parse(v) as T);
  }
  set(k: string, v: unknown): void {
    this.m.set(k, JSON.stringify(v));
  }
}
export const T0 = 1_800_000_000_000;
export class Clock {
  t = T0;
  constructor(readonly skew = 0) {}
  now = (): number => this.t + this.skew;
}
export interface Dev { e: Engine; io: MemIO; local: MemLocal; clock: Clock }
export async function device(clock: Clock, rng: Rng, io = new MemIO(), local = new MemLocal()): Promise<Dev> {
  const e = new Engine({ io, local, now: clock.now, random: (n) => rng.bytes(n) });
  await e.open();
  return { e, io, local, clock };
}
export const newId = (clock: Clock, rng: Rng): string => uuid7(clock.now(), rng.bytes(16));
export async function must(e: Engine, ...drafts: Draft[]): Promise<string> {
  const r = await e.issue(drafts);
  if (!r.ok) throw new Error(`${drafts[r.index]?.type} ${r.rejection.reason} ${r.rejection.detail}`);
  return r.ops[r.ops.length - 1]?.id ?? "";
}
export async function sync(...ds: Dev[]): Promise<void> {
  for (const a of ds) for (const b of ds) if (a !== b) a.io.syncTo(b.io);
  for (const d of ds) await d.e.poll();
}
