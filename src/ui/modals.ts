import { FuzzySuggestModal, Modal, Setting, SuggestModal, type App, type ButtonComponent } from "obsidian";
import { isoDay } from "../core/dates";
import { forecast } from "../core/forecast";
import { endOfDay } from "../core/projection";
import { DAY, type Obj } from "../core/types";
import { isBlank } from "../core/util";
import { reason, t } from "../i18n";
import type { GateInput } from "../service/moves";
import type { Zones } from "../service/zones";

/** 閉じ方によらず、必ず一度だけ答えを返すモーダル */
export abstract class Ask<T> extends Modal {
  private answer: T | null = null;
  private resolve: (v: T | null) => void = () => undefined;
  ask(): Promise<T | null> {
    return new Promise((r) => {
      this.resolve = r;
      this.open();
    });
  }
  protected reply(v: T): void {
    this.answer = v;
    this.close();
  }
  onClose(): void {
    this.contentEl.empty();
    this.resolve(this.answer);
  }
}
export interface Choice<T> { label: string; value: T; cta?: boolean; danger?: boolean }
export interface AskOptions<T> { title: string; lines?: string[]; list?: string[]; choices: Choice<T>[]; /** 元に戻せない処理。見た目と、最初に選ばれるボタンを変える */ final?: boolean; typeNumber?: number; toggle?: string; notes?: string[] }
class ChoiceModal<T> extends Ask<{ value: T; toggled: boolean }> {
  constructor(app: App, private readonly o: AskOptions<T>) {
    super(app);
  }
  onOpen(): void {
    const { o, contentEl } = this;
    this.setTitle(o.title);
    this.modalEl.addClass("folder-zones-modal");
    if (o.final) this.modalEl.addClass("folder-zones-final");
    for (const l of o.lines ?? []) contentEl.createEl("p", { text: l });
    if (o.list?.length) {
      const ul = contentEl.createEl("ul", { cls: "folder-zones-names" });
      o.list.slice(0, 100).forEach((x) => ul.createEl("li", { text: x }));
      if (o.list.length > 100) ul.createEl("li", { text: `+${o.list.length - 100}` });
    }
    let toggled = false;
    if (o.toggle) new Setting(contentEl).setName(o.toggle).addToggle((x) => x.setValue(false).onChange((v) => (toggled = v)));
    for (const n of o.notes ?? []) contentEl.createEl("p", { text: n, cls: "folder-zones-note" });
    const buttons: ButtonComponent[] = [];
    if (o.typeNumber) {
      new Setting(contentEl).setName(t("purge.type", { n: o.typeNumber })).addText((x) => {
        x.inputEl.inputMode = "numeric";
        x.onChange((v) => {
          for (const b of buttons) b.setDisabled(v.trim() !== String(o.typeNumber));
        });
      });
    }
    const bar = new Setting(contentEl).setClass("folder-zones-buttons");
    const cancel = (): void => {
      bar.addButton((b) => {
        b.setButtonText(t("cancel")).onClick(() => this.close());
        if (o.final) window.setTimeout(() => b.buttonEl.focus());
      });
    };
    const add = (): void => o.choices.forEach((c) => {
      bar.addButton((b) => {
        b.setButtonText(c.label).onClick(() => this.reply({ value: c.value, toggled }));
        if (c.danger) b.buttonEl.addClass("mod-warning");
        else if (c.cta) b.setCta();
        if (o.typeNumber) b.setDisabled(true);
        buttons.push(b);
      });
    });
    // 戻せない処理は、いつもの確認とボタンの並びも逆にする
    for (const f of o.final ? [add, cancel] : [cancel, add]) f();
  }
}
export const choose = async <T>(app: App, o: AskOptions<T>): Promise<T | null> => (await new ChoiceModal(app, o).ask())?.value ?? null;
export const chooseWith = <T>(app: App, o: AskOptions<T>): Promise<{ value: T; toggled: boolean } | null> => new ChoiceModal(app, o).ask();

class TextModal extends Ask<string> {
  constructor(app: App, private readonly title: string, private readonly value: string, private readonly go: string) {
    super(app);
  }
  onOpen(): void {
    this.setTitle(this.title);
    let v = this.value;
    new Setting(this.contentEl).setClass("folder-zones-wide").addText((x) => {
      x.setValue(v).onChange((n) => (v = n));
      x.inputEl.ariaLabel = this.title;
      x.inputEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) this.reply(v);
      });
      window.setTimeout(() => x.inputEl.select());
    });
    new Setting(this.contentEl).addButton((b) => b.setButtonText(t("cancel")).onClick(() => this.close())).addButton((b) => b.setButtonText(this.go).setCta().onClick(() => this.reply(v)));
  }
}
export const askText = (app: App, title: string, value = "", go = t("create")): Promise<string | null> => new TextModal(app, title, value, go).ask();

// ---- 生成ゲート（§8.2） ----
export interface GateOptions { name?: string; naming: boolean; previous?: string | null; lease?: number | null; next?: string | null; area?: string | null; areas?: boolean; renew?: boolean; subject?: string }
export interface GateAnswer { name: string; gate: GateInput }
export class GateModal extends Ask<GateAnswer> {
  constructor(app: App, private readonly z: Zones, private readonly o: GateOptions) {
    super(app);
  }
  onOpen(): void {
    const { z, o, contentEl } = this;
    this.setTitle(o.renew ? t("gate.renew") : t("gate.title"));
    this.modalEl.addClass("folder-zones-modal", "folder-zones-gate");
    const now = z.host.now();
    const v = {
      name: o.name ?? "", exit: o.renew ? "" : (o.previous ?? ""), next: o.next ?? "", area: o.area ?? "",
      lease: isoDay(o.lease && o.lease > now ? o.lease : now + z.settings.leaseDays * DAY),
    };
    if (o.subject) contentEl.createEl("p", { text: o.subject, cls: "folder-zones-subject" });
    const limit = z.settings.wipLimit;
    const active = z.model.live().filter((x) => x.state === "PROJECT").length;
    if (limit && !o.renew && active >= limit) contentEl.createEl("p", { text: t("gate.wip", { n: active, limit }), cls: "folder-zones-warning" });
    if (o.naming) new Setting(contentEl).setName(t("gate.name")).setClass("folder-zones-wide").addText((x) => x.setValue(v.name).onChange((n) => (v.name = n)));
    const exit = new Setting(contentEl).setName(t("gate.exit")).setDesc(t("gate.exit.hint")).setClass("folder-zones-wide");
    exit.addTextArea((x) => {
      x.setValue(v.exit).onChange((n) => (v.exit = n));
      x.inputEl.rows = 2;
      window.setTimeout(() => x.inputEl.focus());
    });
    if (o.renew && o.previous) contentEl.createEl("p", { text: t("gate.previous", { text: o.previous }), cls: "folder-zones-note" });
    const lease = new Setting(contentEl).setName(t("gate.lease"));
    lease.addText((x) => {
      x.inputEl.type = "date";
      x.inputEl.min = isoDay(now);
      // 年を5桁以上打てないようにするだけで、期限の長さは制限しない
      x.inputEl.max = "9999-12-31";
      x.setValue(v.lease).onChange((n) => {
        v.lease = n;
        update();
      });
    });
    const record = contentEl.createEl("p", { cls: "folder-zones-note", attr: { "aria-live": "polite" } });
    if (!o.renew) new Setting(contentEl).setName(t("gate.next")).setClass("folder-zones-wide").addText((x) => x.setValue(v.next).onChange((n) => (v.next = n)));
    if (o.areas !== false) {
      const areas = z.model.live().filter((x) => x.state === "AREA").sort((a, b) => a.title.localeCompare(b.title));
      if (areas.length) new Setting(contentEl).setName(t("gate.area")).addDropdown((x) => {
        x.addOption("", "—");
        for (const a of areas) x.addOption(a.id, a.title);
        x.setValue(v.area).onChange((n) => {
          v.area = n;
          update();
        });
      });
    }
    const error = contentEl.createEl("p", { cls: "folder-zones-error", attr: { role: "alert" } });
    const until = (): number | null => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.lease);
      return m ? endOfDay(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
    };
    const update = (): void => {
      const end = until();
      const days = end === null ? 0 : Math.ceil((end - now) / DAY);
      const f = days > 0 ? forecast(z.model.spells(now, v.area || undefined), days) : null;
      const pct = (n: number): number => Math.round(n * 10) * 10;
      record.setText(f ? t("gate.forecast", { n: f.n, days, done: pct(f.done), dropped: pct(f.dropped), open: pct(f.open) }) : "");
    };
    update();
    const submit = (): void => {
      const end = until();
      const why = o.naming && isBlank(v.name) ? "BLANK_TITLE" : isBlank(v.exit) ? "BLANK_EXIT" : end === null || end < now ? "BAD_LEASE" : null;
      if (why) return error.setText(reason(why));
      this.reply({ name: v.name.trim(), gate: { exit_criteria: v.exit.trim(), lease_until: end, ...(isBlank(v.next) ? {} : { next_step: v.next.trim() }), area: v.area || null } });
    };
    contentEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && (e.metaKey || e.ctrlKey || (e.target as HTMLElement).tagName === "INPUT")) {
        e.preventDefault();
        submit();
      }
    });
    new Setting(contentEl).addButton((b) => b.setButtonText(t("cancel")).onClick(() => this.close())).addButton((b) => b.setButtonText(o.naming ? t("create") : t("ok")).setCta().onClick(submit));
  }
}
export const gateFor = (o: Obj | null, now: number): Pick<GateOptions, "previous" | "lease" | "next"> => ({
  previous: o?.exit_criteria ?? null, next: o?.next_step ?? null, lease: o?.lease_until && o.lease_until > now ? o.lease_until : null,
});

// ---- 選ぶ ----
export interface Option<T> { label: string; detail?: string; value: T }
class PickModal<T> extends FuzzySuggestModal<Option<T>> {
  private done: ((v: T | null) => void) | null;
  constructor(app: App, private readonly options: Option<T>[], placeholder: string, done: (v: T | null) => void) {
    super(app);
    this.done = done;
    this.setPlaceholder(placeholder);
    this.emptyStateText = t("empty.search");
  }
  getItems(): Option<T>[] {
    return this.options;
  }
  getItemText(o: Option<T>): string {
    return o.detail ? `${o.label}  ${o.detail}` : o.label;
  }
  onChooseItem(o: Option<T>): void {
    this.done?.(o.value);
    this.done = null;
  }
  onClose(): void {
    // 選んだときも先に閉じるので、選択の通知を待ってから「選ばなかった」とみなす
    window.setTimeout(() => {
      this.done?.(null);
      this.done = null;
    });
  }
}
export const pick = <T>(app: App, options: Option<T>[], placeholder: string): Promise<T | null> => new Promise((r) => new PickModal(app, options, placeholder, r).open());

class TagModal extends SuggestModal<string> {
  private done: ((v: string | null) => void) | null;
  constructor(app: App, private readonly known: string[], count: number, done: (v: string | null) => void) {
    super(app);
    this.done = done;
    this.setPlaceholder(count > 1 ? t("pick.tagFor", { n: count }) : t("pick.tag"));
  }
  getSuggestions(q: string): string[] {
    const s = cleanTag(q);
    const l = this.known.filter((x) => x.toLowerCase().includes(s.toLowerCase())).slice(0, 50);
    return s && !this.known.includes(s) ? [...l, s] : l;
  }
  renderSuggestion(v: string, el: HTMLElement): void {
    el.setText(this.known.includes(v) ? `#${v}` : t("pick.newTag", { tag: v }));
  }
  onChooseSuggestion(v: string): void {
    this.done?.(v);
    this.done = null;
  }
  onClose(): void {
    window.setTimeout(() => {
      this.done?.(null);
      this.done = null;
    });
  }
}
/** Obsidian のタグに使えない文字を除く */
export const cleanTag = (s: string): string => s.trim().replace(/^#+/, "").replace(/[\s\u3000,;:!?"'()[\]{}<>#^|\\.*&%$@+=~`]+/g, "-").replace(/^-+|-+$/g, "").replace(/^\d+$/, "");
export const pickTag = (app: App, known: string[], count: number): Promise<string | null> => new Promise((r) => new TagModal(app, known, count, r).open());
