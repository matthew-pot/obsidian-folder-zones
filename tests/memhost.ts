import { parse, stringify } from "yaml";
import type { Fm } from "../src/core/note";
import { splitNote } from "../src/core/note";
import { basename, dirname, extname, isInside, stem, STORE } from "../src/core/paths";
import { fromUtf8, utf8 } from "../src/core/util";
import type { FileEntry, Host, LinkRef } from "../src/service/host";
import { DEFAULTS, type Settings } from "../src/service/settings";
import { Zones } from "../src/service/zones";
import { Clock, MemIO, MemLocal, Rng } from "./helpers";

interface F { data: Uint8Array; ctime: number; mtime: number }
export class MemHost implements Host {
  readonly configDir = ".obsidian";
  files = new Map<string, F>();
  folders = new Set<string>();
  trashed = new Map<string, Uint8Array>();
  constructor(readonly clock: Clock) {}
  now(): number {
    return this.clock.now();
  }
  private dirs(p: string): void {
    for (let d = dirname(p); d; d = dirname(d)) this.folders.add(d);
  }
  put(p: string, text: string): void {
    this.dirs(p);
    this.files.set(p, { data: utf8(text), ctime: this.files.get(p)?.ctime ?? this.now(), mtime: this.now() });
  }
  text(p: string): string {
    return fromUtf8(this.files.get(p)?.data ?? new Uint8Array());
  }
  list(): FileEntry[] {
    return [
      ...[...this.folders].filter((d) => !isInside(d, STORE)).map((path) => ({ path, folder: true, ctime: 0, mtime: 0, size: 0 })),
      ...[...this.files].filter(([p]) => !isInside(p, STORE)).map(([path, f]) => ({ path, folder: false, ctime: f.ctime, mtime: f.mtime, size: f.data.length })),
    ].sort((a, b) => (a.path < b.path ? -1 : 1));
  }
  entry(path: string): FileEntry | null {
    const f = this.files.get(path);
    if (f) return { path, folder: false, ctime: f.ctime, mtime: f.mtime, size: f.data.length };
    return this.folders.has(path) ? { path, folder: true, ctime: 0, mtime: 0, size: 0 } : null;
  }
  fm(path: string): Fm | null {
    const y = extname(path) === "md" ? splitNote(this.files.get(path)?.data ?? new Uint8Array()).yaml : null;
    return y === null ? null : this.parseYaml(y);
  }
  indexed(): boolean {
    return true;
  }
  async read(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) throw new Error(`ENOENT ${path}`);
    return f.data.slice();
  }
  async write(path: string, data: Uint8Array): Promise<void> {
    this.dirs(path);
    this.files.set(path, { data: data.slice(), ctime: this.files.get(path)?.ctime ?? this.now(), mtime: this.now() });
  }
  async mkdir(path: string): Promise<void> {
    this.folders.add(path);
    this.dirs(path);
  }
  async editFm(path: string, fn: (fm: Fm) => void): Promise<void> {
    if (extname(path) !== "md") throw new Error(`not a note: ${path}`);
    const n = splitNote(await this.read(path));
    const fm = n.yaml === null ? {} : this.parseYaml(n.yaml);
    if (!fm) throw new Error("bad YAML");
    fn(fm);
    const head = Object.keys(fm).length ? utf8(`---\n${this.stringifyYaml(fm)}---\n`) : new Uint8Array();
    const out = new Uint8Array(head.length + n.body.length);
    out.set(head);
    out.set(n.body, head.length);
    await this.write(path, out);
  }
  async rename(from: string, to: string): Promise<void> {
    if (this.entry(to)) throw new Error("exists");
    const moved = new Map<string, string>();
    for (const p of [...this.files.keys()]) if (isInside(p, from)) moved.set(p, to + p.slice(from.length));
    const before = new Map([...this.files.keys()].map((p) => [p, this.links(p)]));
    for (const [a, b] of moved) {
      this.dirs(b);
      this.files.set(b, this.files.get(a) as F);
      this.files.delete(a);
    }
    for (const d of [...this.folders]) {
      if (!isInside(d, from)) continue;
      this.folders.delete(d);
      this.folders.add(to + d.slice(from.length));
      this.dirs(to + d.slice(from.length));
    }
    for (const [p, ls] of before) {
      const at = moved.get(p) ?? p;
      for (const l of ls) {
        const t = l.path && moved.get(l.path);
        const f = this.files.get(at);
        if (t && f && extname(at) === "md") f.data = utf8(fromUtf8(f.data).split(`[[${l.text}]]`).join(`[[${this.linkText(t)}]]`));
      }
    }
  }
  async trash(path: string): Promise<void> {
    for (const [p, f] of [...this.files]) {
      if (!isInside(p, path)) continue;
      this.trashed.set(p, f.data);
      this.files.delete(p);
    }
    for (const d of [...this.folders]) if (isInside(d, path)) this.folders.delete(d);
  }
  links(path: string): LinkRef[] {
    if (extname(path) !== "md") return [];
    return [...this.text(path).matchAll(/(!?)\[\[([^\]]+)\]\]/g)].map((m) => ({ path: this.resolve((m[2] ?? "").split(/[|#]/)[0] ?? ""), embed: m[1] === "!", text: m[2] ?? "" }));
  }
  resolve(link: string): string | null {
    for (const p of [link, `${link}.md`]) if (this.files.has(p)) return p;
    return [...this.files.keys()].sort().find((p) => stem(p) === link || basename(p) === link) ?? null;
  }
  linkText(target: string): string {
    const name = extname(target) === "md" ? stem(target) : basename(target);
    return this.resolve(name) === target ? name : target.replace(/\.md$/, "");
  }
  parseYaml(text: string): Fm | null {
    try {
      const v = parse(text) as unknown;
      if (v === null || v === undefined) return {};
      return typeof v === "object" && !Array.isArray(v) ? (v as Fm) : null;
    } catch {
      return null;
    }
  }
  stringifyYaml(fm: Fm): string {
    return stringify(fm);
  }
  bodyTags(path: string): string[] {
    const body = extname(path) === "md" ? fromUtf8(splitNote(this.files.get(path)?.data ?? new Uint8Array()).body) : "";
    return [...body.matchAll(/(?:^|\s)#([\w/-]+)/g)].map((m) => m[1] ?? "");
  }
}
export interface Vault { z: Zones; host: MemHost; io: MemIO; clock: Clock; base: Map<string, string>; notices: string[] }
export async function vault(clock: Clock, rng: Rng, settings: Partial<Settings> = {}): Promise<Vault> {
  const host = new MemHost(clock);
  const io = new MemIO();
  const z = new Zones({ host, io, local: new MemLocal(), bulk: new MemLocal(), settings: { ...structuredClone(DEFAULTS), setupDone: true, ...settings }, readme: "readme", random: (n) => rng.bytes(n) });
  const notices: string[] = [];
  z.notify = (n) => notices.push(n.kind === "text" ? `${n.key}:${String(n.args?.reason ?? "")}` : n.reason);
  await z.open();
  return { z, host, io, clock, base: new Map(), notices };
}
const set = (v: Vault, p: string, data: string | null): void => {
  if (data === null) v.host.files.delete(p);
  else v.host.put(p, data);
};
/** ファイル同期の模擬。前回の同期から変わった側を写し、両方が変わっていれば競合コピーを残す */
export function syncFiles(a: Vault, b: Vault): void {
  const key = (v: Vault, p: string): string | null => (v.host.files.has(p) ? v.host.text(p) : null);
  const base = a.base;
  for (const p of new Set([...a.host.files.keys(), ...b.host.files.keys(), ...base.keys()])) {
    const [x, y, o] = [key(a, p), key(b, p), base.get(p) ?? null];
    let now = x;
    if (x !== y) {
      if (y === o) set(b, p, x);
      else if (x === o) {
        set(a, p, y);
        now = y;
      }
      else if (x !== null && y !== null) {
        b.host.put(p, x);
        const copy = p.replace(/(\.\w+)$/, " 2$1");
        a.host.put(copy, y);
        b.host.put(copy, y);
        base.set(copy, y);
      } else {
        now = x ?? y;
        set(x === null ? a : b, p, now);
      }
    }
    if (now === null) base.delete(p);
    else base.set(p, now);
  }
  a.io.syncTo(b.io);
  b.io.syncTo(a.io);
}
