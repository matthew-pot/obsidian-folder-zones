// サブフォルダの期限を決める画面と、その保存
import { Setting } from "obsidian";
import { isoDay } from "../core/dates";
import { endOfDay } from "../core/projection";
import { DAY } from "../core/types";
import { uuid7 } from "../core/util";
import { reason, t } from "../i18n";
import { prune, recordOf, setDue } from "../service/subfolders";
import type { Item } from "../service/zones";
import type { Ctl } from "./ctl";
import { Ask } from "./modals";

/** 日付の欄の値を、その日の終わりの時刻にする */
export function parseDue(v: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return m ? endOfDay(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
}
/** null は期限の削除。保存できなければ元に戻して false */
export async function changeDue(ctl: Ctl, i: Pick<Item, "path" | "name">, due: number | null): Promise<boolean> {
  const { settings: s, z } = ctl;
  const put = async (path: string, to: number | null, newId: string): Promise<{ id: string; old: number | null } | null> => {
    const old = recordOf(s, path)?.[1].due ?? null;
    const id = setDue(s, path, to, newId);
    const ok = await ctl.guard(async () => {
      prune(s);
      await ctl.shell.saveSettings();
      return true;
    });
    if (ok) return { id, old };
    setDue(s, path, old, id);
    prune(s);
    return null;
  };
  const r = await put(i.path, due, uuid7(z.host.now()));
  if (!r) return false;
  const undo = async (): Promise<boolean> => {
    // 後で名前が変わっていれば、今の場所に戻す。期限が変わっていれば触らない
    const path = s.subfolders[r.id]?.path ?? i.path;
    if (!z.host.entry(path)?.folder || (recordOf(s, path)?.[1].due ?? null) !== due) return false;
    return (await put(path, r.old, r.id)) !== null;
  };
  ctl.finish({ ok: true, undo }, t(due === null ? "done.dueOff" : "done.due", { name: i.name }));
  return true;
}

class DueModal extends Ask<{ due: number | null }> {
  constructor(private readonly ctl: Ctl, private readonly name: string, private readonly due: number | null) {
    super(ctl.app);
  }
  onOpen(): void {
    const { ctl, contentEl } = this;
    const now = ctl.z.host.now();
    this.setTitle(t(this.due === null ? "due.set" : "due.change"));
    this.modalEl.addClass("folder-zones-modal");
    contentEl.createEl("p", { text: this.name, cls: "folder-zones-subject" });
    let v = isoDay(this.due ?? now + ctl.settings.leaseDays * DAY);
    const error = createEl("p", { cls: "folder-zones-error", attr: { role: "alert" } });
    const submit = (): void => {
      const due = parseDue(v);
      if (due === null || due < now) return error.setText(reason("BAD_LEASE"));
      this.reply({ due });
    };
    new Setting(contentEl).setName(t("gate.lease")).addText((x) => {
      x.inputEl.type = "date";
      x.inputEl.min = isoDay(now);
      x.inputEl.max = "9999-12-31";
      x.setValue(v).onChange((n) => (v = n));
      x.inputEl.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        submit();
      });
      window.setTimeout(() => x.inputEl.focus());
    });
    contentEl.append(error);
    const row = new Setting(contentEl);
    if (this.due !== null) row.addButton((b) => b.setButtonText(t("due.remove")).onClick(() => this.reply({ due: null })));
    row.addButton((b) => b.setButtonText(t("cancel")).onClick(() => this.close())).addButton((b) => b.setButtonText(t("ok")).setCta().onClick(submit));
  }
}
export async function editDue(ctl: Ctl, i: Item): Promise<void> {
  const a = await new DueModal(ctl, i.name, i.due ?? null).ask();
  if (a && a.due !== (i.due ?? null)) await changeDue(ctl, i, a.due);
}
