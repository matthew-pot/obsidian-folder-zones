import { Menu, Modal, Notice, Platform, Setting, setIcon } from "obsidian";
import { isoDay } from "../core/dates";
import { atTime, check, slots, type Alert, type Deadline, type Reminder, type Seen } from "../core/remind";
import type { Obj } from "../core/types";
import { uuid7 } from "../core/util";
import { day, paired, t } from "../i18n";
import type { Ctl } from "./ctl";
import { locOf } from "./places";

const SEEN = "reminded";
const SHOWN = 6;
const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const when = (ms: number): string => `${day(ms)} ${clock(ms)}`;
const projects = (ctl: Ctl): Obj[] => ctl.z.model.live().filter((o) => o.state === "PROJECT" && o.discarded_at === null);
const mine = (ctl: Ctl, id: string): Reminder[] => ctl.settings.reminders.filter((r) => r.obj === id && r.at > ctl.z.host.now()).sort((a, b) => a.at - b.at);

/** 次に知らせる時刻。詳細欄に出す */
export function nextText(ctl: Ctl, o: Obj): string {
  const now = ctl.z.host.now();
  const auto = o.lease_until === null ? [] : slots(o.lease_until, ctl.settings).filter((x) => x > now);
  const next = Math.min(...auto, ...mine(ctl, o.id).map((r) => r.at));
  return Number.isFinite(next) ? t("remind.next", { at: when(next) }) : t("remind.none");
}
async function save(ctl: Ctl, list: Reminder[]): Promise<void> {
  ctl.settings.reminders = list;
  await ctl.shell.saveSettings();
}
async function addReminder(ctl: Ctl, obj: string, at: number, note = ""): Promise<void> {
  await save(ctl, [...ctl.settings.reminders, { id: uuid7(ctl.z.host.now()), obj, at, ...(note.trim() ? { note: note.trim() } : {}) }]);
}
const textOf = (a: Alert): string => {
  const left = a.days === null ? "" : a.days > 0 ? t("remind.left", { n: a.days }) : a.days === 0 ? t("remind.today") : t("remind.over", { n: -a.days });
  return [a.reminder?.note, left].filter(Boolean).join(" · ");
};

/** 期限と時刻を確かめて、知らせる。30秒ごとに呼ぶ */
export async function remind(ctl: Ctl, starting: boolean): Promise<void> {
  const { z, settings: s } = ctl;
  const all: Deadline[] = projects(ctl).map((o) => ({ id: o.id, lease: o.lease_until }));
  const r = check(all, s.reminders, s, z.env.bulk.get<Seen>(SEEN), z.host.now(), starting);
  z.env.bulk.set(SEEN, r.seen);
  if (r.alerts.length) show(ctl, r.alerts);
  if (r.keep.length < s.reminders.length) await save(ctl, r.keep);
}
const openProject = (ctl: Ctl, id: string): void => {
  const o = ctl.z.model.get(id);
  if (!o) return;
  const i = ctl.z.itemOf(o);
  void (i.folder ? ctl.openLoc(locOf(i)) : ctl.openItem(i, false));
};
function show(ctl: Ctl, alerts: Alert[]): void {
  const name = (a: Alert): string => ctl.z.model.get(a.obj)?.title ?? "";
  const f = createFragment();
  const box = f.createDiv({ cls: "folder-zones-remind" });
  box.createDiv({ text: t("remind"), cls: "folder-zones-title" });
  // 読んでから閉じられるように、押すまで消さない
  const notice = new Notice(f, 0);
  // 自分で決めた時刻のもの、過ぎたもの、近いものの順
  alerts = [...alerts].sort((a, b) => Number(!a.reminder) - Number(!b.reminder) || (a.days ?? 0) - (b.days ?? 0));
  for (const a of alerts) {
    const line = box.createDiv({ cls: `folder-zones-remind-row${a.days !== null && a.days < 0 ? " is-overdue" : ""}` });
    const b = line.createEl("button", { cls: "folder-zones-remind-go" });
    b.createSpan({ text: name(a), cls: "folder-zones-remind-name" });
    b.createSpan({ text: textOf(a), cls: "folder-zones-remind-text" });
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      openProject(ctl, a.obj);
      drop();
    });
    const later = line.createEl("button", { cls: "clickable-icon", attr: { "aria-label": paired(t("remind.later"), name(a)) } });
    setIcon(later, "alarm-clock");
    later.addEventListener("click", (e) => {
      e.stopPropagation();
      laterMenu(ctl, a, drop).showAtMouseEvent(e);
    });
    const drop = (): void => {
      line.remove();
      if (!box.querySelector(".folder-zones-remind-row")) notice.hide();
    };
  }
  ctl.say(alerts.map((a) => `${name(a)} ${textOf(a)}`).join("\n"));
  const only = alerts.length === 1 ? alerts[0] : undefined;
  // Obsidian を見ているときは、画面の中の通知だけで足りる
  if (ctl.settings.systemNotify && !activeDocument.hasFocus()) systemNotice(
    only ? name(only) : t("remind.many", { n: alerts.length }),
    only ? textOf(only) : alerts.slice(0, SHOWN).map((a) => paired(name(a), textOf(a))).join("\n"),
    () => (only ? openProject(ctl, only.obj) : void ctl.openHome()),
  );
}
/** パソコンの通知。スマートフォンの Obsidian からは出せない */
export function systemNotice(title: string, body: string, run: () => void): boolean {
  if (Platform.isMobile || typeof Notification === "undefined" || Notification.permission === "denied") return false;
  try {
    const n = new Notification(title, { body });
    n.onclick = () => {
      window.focus();
      run();
    };
    return true;
  } catch (e) {
    console.error("Folder Zones", e);
    return false;
  }
}
function laterMenu(ctl: Ctl, a: Alert, done: () => void): Menu {
  const m = new Menu();
  const now = ctl.z.host.now();
  const put = (title: string, at: number): void => void m.addItem((x) => x.setTitle(title).setIcon("alarm-clock").onClick(() => {
    done();
    void ctl.guard(() => addReminder(ctl, a.obj, at, a.reminder?.note).then(() => true)).then((ok) => ok && ctl.toast(t("remind.set", { at: when(at) })));
  }));
  put(t("remind.hour"), now + 3_600_000);
  put(t("remind.tomorrow"), atTime(now, 1, ctl.settings.remindTime));
  put(t("remind.3days"), atTime(now, 3, ctl.settings.remindTime));
  const o = ctl.z.model.get(a.obj);
  if (o) {
    m.addItem((x) => x.setTitle(t("remind.pick")).setIcon("calendar-clock").onClick(() => new RemindModal(ctl, o).open()));
    m.addItem((x) => x.setTitle(t("gate.renew")).setIcon("calendar-plus").onClick(() => void ctl.renew(o)));
  }
  return m;
}

/** 1つの Project のリマインダーを見て、足して、消す */
export class RemindModal extends Modal {
  constructor(private readonly ctl: Ctl, private readonly o: Obj) {
    super(ctl.app);
  }
  onClose(): void {
    this.contentEl.empty();
  }
  onOpen(): void {
    const { ctl, o, contentEl } = this;
    this.setTitle(t("remind"));
    this.modalEl.addClass("folder-zones-modal");
    contentEl.createEl("p", { text: o.title, cls: "folder-zones-subject" });
    const now = ctl.z.host.now();
    const auto = o.lease_until === null ? [] : slots(o.lease_until, ctl.settings).filter((x) => x > now);
    contentEl.createEl("p", { text: ctl.settings.remind ? (auto.length ? t("remind.auto", { list: auto.map(when).join(" / ") }) : t("remind.autoNone")) : t("remind.autoOff"), cls: "folder-zones-note" });
    const list = contentEl.createDiv();
    const draw = (): void => {
      list.empty();
      for (const r of mine(ctl, o.id)) new Setting(list).setName(when(r.at)).setDesc(r.note ?? "").addExtraButton((b) => b.setIcon("x").setTooltip(t("delete")).onClick(() => {
        void ctl.guard(() => save(ctl, ctl.settings.reminders.filter((x) => x.id !== r.id))).then(draw);
      }));
    };
    draw();
    const first = atTime(now, 1, ctl.settings.remindTime);
    let at = `${isoDay(first)}T${clock(first)}`;
    let note = "";
    let memo: HTMLInputElement | null = null;
    new Setting(contentEl).setName(t("remind.at")).addText((x) => {
      x.inputEl.type = "datetime-local";
      x.setValue(at).onChange((v) => (at = v));
    });
    new Setting(contentEl).setName(t("remind.note")).setClass("folder-zones-wide").addText((x) => {
      memo = x.inputEl;
      x.onChange((v) => (note = v));
    });
    const error = contentEl.createEl("p", { cls: "folder-zones-error", attr: { role: "alert" } });
    let busy = false;
    const add = async (): Promise<void> => {
      if (busy) return;
      const ms = new Date(at).getTime();
      if (!(ms > ctl.z.host.now())) return error.setText(t("remind.past"));
      error.empty();
      busy = true;
      const ok = await ctl.guard(() => addReminder(ctl, o.id, ms, note).then(() => true));
      busy = false;
      if (!ok) return;
      note = "";
      if (memo) memo.value = "";
      draw();
    };
    new Setting(contentEl).addButton((b) => b.setButtonText(t("close")).onClick(() => this.close())).addButton((b) => b.setButtonText(t("add")).setCta().onClick(() => void add()));
  }
}
