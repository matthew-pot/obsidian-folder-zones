import { Modal, Setting, type ButtonComponent } from "obsidian";
import { ZONES, type Zone } from "../core/types";
import { ZONE_NAME, aside, listed, paired, reason, t } from "../i18n";
import { importAll, parentCandidates, proposal, type Row } from "../service/setup";
import type { Ctl } from "./ctl";

export const lines = (s: string): string[] => [...new Set(s.split("\n").map((x) => x.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean))];
const PAGE = 200;
/** 今ある Vault の取り込み（§10.1）。計画を見せ、バックアップの確認を取ってから1件ずつ確定する */
export class SetupModal extends Modal {
  private rows: Row[] = [];
  private running = false;
  private stop = false;
  private backup = false;
  private readonly chosen = new Map<string, Zone>();
  constructor(private readonly ctl: Ctl, private readonly closed?: () => void) {
    super(ctl.app);
  }
  onOpen(): void {
    this.setTitle(t("setup.title"));
    this.modalEl.addClass("folder-zones-modal", "mod-wide");
    this.render();
  }
  onClose(): void {
    this.stop = true;
    this.contentEl.empty();
    this.closed?.();
  }
  private async changed(): Promise<void> {
    await this.ctl.shell.saveSettings();
    this.render();
  }
  private render(): void {
    const { ctl, contentEl: el } = this;
    const { z } = ctl;
    const s = z.settings;
    el.empty();
    el.createEl("p", { text: t("setup.intro") });
    el.createEl("p", { text: t("set.sync.d"), cls: "folder-zones-note" });
    const parents = [...new Set([...parentCandidates(z), ...s.transparent])];
    if (parents.length) {
      new Setting(el).setName(t("setup.transparent")).setHeading();
      for (const p of parents) new Setting(el).setName(p).addToggle((x) => x.setValue(s.transparent.includes(p)).onChange((on) => {
        s.transparent = on ? [...s.transparent, p] : s.transparent.filter((y) => y !== p);
        void this.changed();
      }));
    }
    new Setting(el).setName(t("setup.unmanaged")).setClass("folder-zones-wide").addTextArea((x) => {
      x.setValue(s.unmanaged.join("\n"));
      x.inputEl.addEventListener("change", () => {
        s.unmanaged = lines(x.getValue());
        void this.changed();
      });
    });
    this.rows = proposal(z).map((r) => ({ ...r, zone: this.chosen.get(r.path) ?? r.zone }));
    const list = el.createDiv({ cls: "folder-zones-plan" });
    if (!this.rows.length) list.createEl("p", { text: t("setup.nothing"), cls: "folder-zones-note" });
    else new Setting(list).setName(t("setup.all")).addDropdown((x) => {
      x.addOption("", "—");
      for (const zone of ZONES) x.addOption(zone, ZONE_NAME[zone]);
      x.onChange((v) => {
        if (!v) return;
        for (const r of this.rows) this.chosen.set(r.path, v as Zone);
        this.render();
      });
    });
    const more = (from: number): void => {
      for (const r of this.rows.slice(from, from + PAGE)) {
        new Setting(list).setName(r.path).setDesc(r.folder ? t("setup.notes", { n: r.notes }) : "").addDropdown((x) => {
          for (const zone of ZONES) x.addOption(zone, ZONE_NAME[zone]);
          x.selectEl.ariaLabel = paired(r.path, t("set.pickZone"));
          x.setValue(r.zone).onChange((v) => {
            r.zone = v as Zone;
            this.chosen.set(r.path, r.zone);
          });
        });
      }
      const rest = this.rows.length - from - PAGE;
      if (rest > 0) {
        const b = list.createEl("button", { text: `${t("more")} (${rest})` });
        b.addEventListener("click", () => {
          b.remove();
          more(from + PAGE);
        });
      }
    };
    more(0);
    el.createEl("p", { text: t("setup.project"), cls: "folder-zones-note" });
    new Setting(el).setName(t("set.treeFirst")).setDesc(t("setup.treeFirst.d")).addToggle((x) => x.setValue(s.treeFirst).onChange((on) => {
      s.treeFirst = on;
      void ctl.shell.saveSettings();
    }));
    let go: ButtonComponent | null = null;
    new Setting(el).setName(t("setup.backup")).addToggle((x) => x.setValue(this.backup).onChange((on) => {
      this.backup = on;
      go?.setDisabled(!on);
    }));
    const status = el.createEl("p", { cls: "folder-zones-note", attr: { "aria-live": "polite" } });
    new Setting(el)
      .addButton((b) => b.setButtonText(t("setup.later")).onClick(async () => {
        if (this.running) this.stop = true;
        else {
          s.setupLater = true;
          await ctl.shell.saveSettings();
          this.close();
        }
      }))
      .addButton((b) => {
        go = b;
        b.setButtonText(t("setup.run")).setCta().setDisabled(!this.backup).onClick(() => void this.go(status, b));
      });
  }
  private async go(status: HTMLElement, b: ButtonComponent): Promise<void> {
    if (this.running) return;
    const { ctl } = this;
    const { z } = ctl;
    this.running = true;
    this.stop = false;
    b.setDisabled(true);
    const total = this.rows.length;
    const r = await ctl.guard(() => importAll(z, this.rows, (done) => status.setText(t("setup.progress", { done, total })), () => this.stop));
    this.running = false;
    if (!r) return;
    z.settings.unset = [...new Set([...z.settings.unset, ...r.unset])];
    const finished = r.done === total;
    if (finished) z.settings.setupDone = true;
    await ctl.shell.saveSettings();
    if (!finished) ctl.toast(t("setup.cancelled"));
    ctl.toast(t("setup.done", { n: r.done, before: r.before.resolved, after: r.after.resolved }));
    if (r.failed.length) ctl.toast(t("setup.failed", { names: listed(r.failed.map((f) => `${f.path}${aside(reason(f.reason))}`)) }));
    this.close();
    if (finished) await ctl.openHome();
  }
}
