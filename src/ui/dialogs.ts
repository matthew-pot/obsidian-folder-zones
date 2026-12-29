import { Modal, Setting, type ButtonComponent, type App } from "obsidian";
import type { Obj } from "../core/types";
import { fromUtf8 } from "../core/util";
import { dotted, listed, reason, t } from "../i18n";
import { exportAll, notesWithKeys, stripKeys } from "../service/export";
import { applyMerge, planMerge, refactor, sections, type MergePlan } from "../service/review";
import type { Ctl } from "./ctl";
import { lineDiff } from "./diff";
import { choose, chooseWith } from "./modals";

/** 2つの本文の違いを行ごとに並べる */
export class DiffModal extends Modal {
  constructor(app: App, private readonly heading: string, private readonly before: string, private readonly after: string) {
    super(app);
  }
  onOpen(): void {
    this.setTitle(this.heading);
    this.modalEl.addClass("folder-zones-modal", "mod-wide");
    renderDiff(this.contentEl, this.before, this.after);
  }
  onClose(): void {
    this.contentEl.empty();
  }
}
export function renderDiff(parent: HTMLElement, before: string, after: string): void {
  const lines = lineDiff(before, after);
  if (lines.every((l) => l.kind === " ")) return void parent.createEl("p", { text: t("merge.same") });
  const pre = parent.createEl("pre", { cls: "folder-zones-diff" });
  for (const l of lines) pre.createDiv({ text: `${l.kind} ${l.text}`, cls: l.kind === "+" ? "is-added" : l.kind === "-" ? "is-removed" : "" });
}

class MergeModal extends Modal {
  constructor(private readonly ctl: Ctl, private readonly fork: Obj, private readonly plan: MergePlan) {
    super(ctl.app);
  }
  onOpen(): void {
    const { plan, contentEl } = this;
    this.setTitle(t("merge.title", { name: plan.source.title }));
    this.modalEl.addClass("folder-zones-modal", "mod-wide");
    if (plan.before === plan.after) return void contentEl.createEl("p", { text: t("merge.same") });
    let text = plan.after;
    const error = createEl("p", { cls: "folder-zones-error", attr: { role: "alert" } });
    if (plan.conflicts) {
      contentEl.createEl("p", { text: t("merge.conflicts", { n: plan.conflicts }), cls: "folder-zones-warning" });
      const area = contentEl.createEl("textarea", { cls: "folder-zones-merge", text });
      area.addEventListener("input", () => (text = area.value));
    } else renderDiff(contentEl, plan.before, plan.after);
    contentEl.append(error);
    new Setting(contentEl).addButton((b) => b.setButtonText(t("cancel")).onClick(() => this.close())).addButton((b) => b.setButtonText(t("merge.apply")).setCta().onClick(async () => {
      // 「=======」は見出しの下線にもなるので、食い違いがあったときだけ見る
      if (/^(<{7}|>{7}) /m.test(text) || (plan.conflicts && /^={7}$/m.test(text) && !/^={7}$/m.test(plan.before))) return error.setText(t("merge.left"));
      error.empty();
      const r = await this.ctl.guard(() => applyMerge(this.ctl.z, this.fork, plan, text));
      if (this.ctl.finish(r, t("merge.done"))) this.close();
    }));
  }
  onClose(): void {
    this.contentEl.empty();
  }
}
export async function mergeDialog(ctl: Ctl, fork: Obj): Promise<void> {
  const p = await ctl.guard(() => planMerge(ctl.z, fork));
  if (!p) return;
  if ("error" in p) return ctl.toast(reason(p.error));
  new MergeModal(ctl, fork, p).open();
}

class RefactorModal extends Modal {
  constructor(private readonly ctl: Ctl, private readonly o: Obj, private readonly text: string) {
    super(ctl.app);
  }
  onOpen(): void {
    const { contentEl, ctl, o } = this;
    this.setTitle(t("refactor.title"));
    this.modalEl.addClass("folder-zones-modal", "mod-wide");
    contentEl.createEl("p", { text: t("refactor.text") });
    let title = o.title;
    new Setting(contentEl).setName(t("gate.name")).addText((x) => x.setValue(title).onChange((v) => (title = v)));
    const parts = sections(this.text).map((s) => ({ ...s, on: !s.log }));
    const list = contentEl.createDiv({ cls: "folder-zones-sections" });
    for (const s of parts) {
      new Setting(list).setName(s.title || t("refactor.head")).setDesc(dotted([...(s.log ? [t("refactor.log")] : []), s.text.replace(/^#+.*\n?/, "").replace(/\s+/g, " ").slice(0, 80)])).addToggle((x) => x.setValue(s.on).onChange((v) => (s.on = v)));
    }
    const buttons: ButtonComponent[] = [];
    const go = async (outcome: "DONE" | "DROPPED"): Promise<void> => {
      for (const b of buttons) b.setDisabled(true);
      const r = await ctl.guard(() => refactor(ctl.z, o, title, parts.filter((s) => s.on).map((s) => s.text), outcome));
      if (ctl.finish(r, t("done.freeze", { n: 1 }))) this.close();
      else for (const b of buttons) b.setDisabled(false);
    };
    new Setting(contentEl)
      .addButton((b) => b.setButtonText(t("cancel")).onClick(() => this.close()))
      .addButton((b) => void buttons.push(b.setButtonText(t("freeze.dropped")).onClick(() => void go("DROPPED"))))
      .addButton((b) => void buttons.push(b.setButtonText(t("freeze.done")).setCta().onClick(() => void go("DONE"))));
  }
  onClose(): void {
    this.contentEl.empty();
  }
}
export async function refactorDialog(ctl: Ctl, o: Obj): Promise<void> {
  const p = ctl.z.path(o.id);
  if (!p) return ctl.toast(reason("MISSING_FILE"));
  new RefactorModal(ctl, o, fromUtf8((await ctl.z.contentOf(p)).body)).open();
}

export async function exportDialog(ctl: Ctl): Promise<void> {
  const a = await chooseWith(ctl.app, { title: t("export.title"), lines: [t("export.text")], toggle: t("export.prov"), choices: [{ label: t("ok"), value: true, cta: true }] });
  if (!a) return;
  const r = await ctl.guard(() => exportAll(ctl.z, a.toggled));
  if (!r) return;
  await ctl.shell.saveSettings();
  ctl.toast(t("export.done", { folder: r.folder, n: r.files }));
  if (r.missing.length) ctl.toast(t("export.missing", { names: listed(r.missing) }));
}
export async function stripDialog(ctl: Ctl): Promise<void> {
  const n = notesWithKeys(ctl.z).length;
  if (!n) return ctl.toast(t("strip.done", { n: 0 }));
  if (!(await choose(ctl.app, { title: t("strip.title"), lines: [t("strip.text", { n })], choices: [{ label: t("delete"), value: true, danger: true }], final: true }))) return;
  const r = await ctl.guard(() => stripKeys(ctl.z));
  await ctl.shell.saveSettings();
  if (r) ctl.toast(r.ok ? t("strip.done", { n: r.count }) : reason(r.reason));
}
