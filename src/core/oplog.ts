import { isOpId, idDev } from "./hlc";
import type { StoreIO } from "./io";
import { STORE } from "./paths";
import type { LoggedOp, Op } from "./types";
import { canonical, crc32, fromUtf8, hash } from "./util";

export const LOG_DIR = `${STORE}/oplog`;
export const SEGMENT_BYTES = 1 << 20;
export const SEGMENT_OPS = 10_000;
export const GENESIS = hash("");

export const segmentPath = (dev: string, n: number): string => `${LOG_DIR}/${dev}/${String(n).padStart(6, "0")}.jsonl`;
export const isDeviceId = (s: string): boolean => /^dev-[0-9a-f]{8}$/.test(s);

export function encodeOp(op: Omit<Op, "crc">): string {
  const body = canonical({ ...op, crc: undefined });
  return `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
}
export type ParsedLine = { op: LoggedOp } | { error: "TORN" | "BAD" };

/** 1行を検査して読む（§4.1、§10.4）。途中で切れた行は TORN、形の合わない行は BAD */
export function decodeOp(line: string, dev: string): ParsedLine {
  const m = /^(.*),"crc":"([0-9a-f]{8})"\}$/s.exec(line);
  if (!m || crc32(m[1] + "}") !== m[2]) return { error: "TORN" };
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return { error: "BAD" };
  }
  const ok =
    o.v === 2 && isOpId(o.id) && o.dev === dev && idDev(o.id) === dev && Number.isSafeInteger(o.seq) && (o.seq as number) > 0 &&
    typeof o.type === "string" && isObject(o.args) && isObject(o.seen) && typeof o.prev === "string" &&
    (o.obj === undefined || typeof o.obj === "string") && (o.pre === undefined || isObject(o.pre)) &&
    Object.values(o.seen).every((x) => Array.isArray(x) && Number.isSafeInteger(x[0]) && typeof x[1] === "string");
  return ok ? { op: { ...(o as unknown as Op), hash: hash(line) } as LoggedOp } : { error: "BAD" };
}
const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

export interface SegmentRead { ops: LoggedOp[]; bad: number; torn: boolean }
export function decodeSegment(data: Uint8Array, dev: string): SegmentRead {
  const out: SegmentRead = { ops: [], bad: 0, torn: false };
  const lines = fromUtf8(data).split("\n");
  for (const [i, line] of lines.entries()) {
    if (!line) continue;
    const r = decodeOp(line, dev);
    if ("op" in r) out.ops.push(r.op);
    // 書きかけなのは、改行の付いていない最後の行だけ。ほかは壊れている
    else if (r.error === "TORN" && i === lines.length - 1) out.torn = true;
    else out.bad++;
  }
  return out;
}

/** 全端末のログのうち、前回から大きさか時刻の変わった分だけを読む */
export class LogReader {
  private readonly seen = new Map<string, string>();
  constructor(private readonly io: StoreIO) {}
  async poll(): Promise<{ ops: LoggedOp[]; bad: string[] }> {
    const ops: LoggedOp[] = [];
    const bad: string[] = [];
    for (const dev of (await this.io.list(LOG_DIR)).folders.filter(isDeviceId).sort()) {
      const files = (await this.io.list(`${LOG_DIR}/${dev}`)).files;
      // 「000001 2.jsonl」のような同期の競合コピーも読む（操作は集合なので重なっても害はない）
      for (const f of files.filter((x) => /^\d{6}.*\.jsonl$/.test(x)).sort()) {
        const path = `${LOG_DIR}/${dev}/${f}`;
        const st = await this.io.stat(path);
        const mark = st ? `${st.size}/${st.mtime}` : "";
        if (!st || this.seen.get(path) === mark) continue;
        const data = await this.io.read(path);
        if (!data) continue;
        const r = decodeSegment(data, dev);
        if (r.bad) bad.push(path);
        if (!r.torn) this.seen.set(path, mark);
        ops.push(...r.ops);
      }
    }
    return { ops, bad };
  }
}

/** 自端末のログへの追記。1ファイルに書くのは1台だけ */
export class LogWriter {
  private segment = 0;
  private bytes = 0;
  private count = 0;
  constructor(private readonly io: StoreIO, readonly dev: string) {}
  async open(): Promise<void> {
    const files = (await this.io.list(`${LOG_DIR}/${this.dev}`)).files.filter((x) => /^\d{6}\.jsonl$/.test(x)).sort();
    const last = files[files.length - 1];
    this.segment = last ? Number(last.slice(0, 6)) : 1;
    const data = last ? await this.io.read(`${LOG_DIR}/${this.dev}/${last}`) : null;
    this.bytes = data?.length ?? 0;
    this.count = data ? fromUtf8(data).split("\n").length : 0;
    // 切れた最終行の後ろに書くと、その行まで壊れたままつながる
    if (data?.length && data[data.length - 1] !== 10) this.rotate();
  }
  private rotate(): void {
    this.segment++;
    this.bytes = this.count = 0;
  }
  async append(lines: string[]): Promise<void> {
    if (this.bytes >= SEGMENT_BYTES || this.count >= SEGMENT_OPS) this.rotate();
    const path = segmentPath(this.dev, this.segment);
    const text = lines.map((l) => l + "\n").join("");
    await this.io.append(path, text);
    const back = await this.io.read(path);
    if (!back || !fromUtf8(back).endsWith(text)) {
      this.rotate();
      throw new Error("LOG_WRITE_FAILED");
    }
    this.bytes = back.length;
    this.count += lines.length;
  }
  get current(): number {
    return this.segment;
  }
}
