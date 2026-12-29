import { editDelta } from "../core/energy";
import { splitNote } from "../core/note";
import { extname, isInside } from "../core/paths";
import { fromUtf8, utf8 } from "../core/util";
import { novelty } from "../core/zstd";
import type { Zones } from "./zones";

export const FLUSH_EVERY = 30 * 60_000;
/** 編集量を測り、30 分ごとに EDIT_SUMMARY として記録する（§8.3） */
export class EditMeter {
  private readonly before = new Map<string, string>();
  private pending: Record<string, number>;
  private last: number;
  private templates: Uint8Array | null = null;
  constructor(private readonly z: Zones) {
    this.pending = z.env.bulk.get<Record<string, number>>("edits") ?? {};
    this.last = z.host.now();
  }
  /** エディタで開いたノートだけを測る。同期で届いた変更は、編集した端末の側で数える */
  async opened(path: string): Promise<void> {
    if (extname(path) !== "md" || this.before.has(path)) return;
    try {
      this.before.set(path, fromUtf8(splitNote(await this.z.host.read(path)).body));
    } catch {
      // 開いた直後に消えた
    }
    if (this.before.size > 100) this.before.delete(this.before.keys().next().value ?? "");
  }
  renamed(from: string, to: string): void {
    const t = this.before.get(from);
    if (t === undefined) return;
    this.before.delete(from);
    this.before.set(to, t);
  }
  async modified(path: string): Promise<void> {
    const old = this.before.get(path);
    const o = this.z.objAt(path);
    if (old === undefined) return;
    const text = fromUtf8(splitNote(await this.z.host.read(path)).body);
    this.before.set(path, text);
    if (!o || o.effective === "ARCHIVE" || o.discarded_at !== null || text === old) return;
    const d = editDelta(old, text);
    if (!d.amount) return;
    const nu = this.z.settings.novelty ? novelty(utf8(d.inserted), await this.dictionary(old)) : 1;
    const amount = Math.round(nu * d.amount);
    if (amount <= 0) return;
    const id = o.container ?? o.id;
    this.pending[id] = (this.pending[id] ?? 0) + amount;
    this.z.env.bulk.set("edits", this.pending);
  }
  private async dictionary(old: string): Promise<Uint8Array> {
    const dir = this.z.settings.templateFolder;
    if (!this.templates) {
      let all = "";
      if (dir) for (const f of this.z.host.list()) if (!f.folder && extname(f.path) === "md" && isInside(f.path, dir) && all.length < 60_000) all += fromUtf8(await this.z.host.read(f.path));
      this.templates = utf8(all.slice(0, 60_000));
    }
    const a = this.templates;
    const b = utf8(old.slice(-120_000));
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  }
  async flush(force = false): Promise<void> {
    if (!force && this.z.host.now() - this.last < FLUSH_EVERY) return;
    this.last = this.z.host.now();
    this.templates = null;
    const all = this.pending;
    this.pending = {};
    this.z.env.bulk.set("edits", {});
    for (const [obj, amount] of Object.entries(all)) {
      const o = this.z.model.get(obj);
      // 廃棄や凍結と行き違った編集は、記録しても棄却されるだけ
      if (o && o.discarded_at === null && o.effective !== "ARCHIVE") await this.z.engine.issue([{ type: "EDIT_SUMMARY", obj, args: { amount } }]);
    }
  }
}
