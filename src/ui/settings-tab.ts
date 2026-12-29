import { Platform, PluginSettingTab, Setting, debounce, setIcon, type App, type ColorComponent, type Plugin } from "obsidian";
import { COLORS, colorProps, isColorName, isHex, toHex, type ColorName } from "../core/colors";
import { DATE_FORMATS } from "../core/dates";
import { isTime, parseDays } from "../core/remind";
import { ZONES } from "../core/types";
import { ZONE_NAME, day, paired, t, type Key } from "../i18n";
import type { Settings } from "../service/settings";
import { flatten } from "../service/setup";
import type { Ctl } from "./ctl";
import { exportDialog, stripDialog } from "./dialogs";
import { ZONE_ICON } from "./places";
import { systemNotice } from "./remind";
import { lines } from "./setup";

type Flag = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];
type Num = { [K in keyof Settings]: Settings[K] extends number ? K : never }[keyof Settings];
export class SettingsTab extends PluginSettingTab {
  constructor(app: App, plugin: Plugin, private readonly settings: Settings, private readonly ctl: () => Ctl | null, private readonly save: () => Promise<void>) {
    super(app, plugin);
  }
  /** ゾーンごとの色。左のアイコンが見本になる */
  private colors(): void {
    const { containerEl: el, settings: s } = this;
    // 色を動かしている間は続けて呼ばれるので、保存はまとめる
    const saveSoon = debounce(() => void this.save(), 300, true);
    const paint = (): void => el.setCssProps(colorProps(s.colors));
    el.addClass("folder-zones-colored");
    paint();
    for (const z of ZONES) {
      const row = new Setting(el).setName(ZONE_NAME[z]).setClass("folder-zones-color-row");
      const icon = createSpan({ cls: `folder-zones-icon is-${z}` });
      setIcon(icon, ZONE_ICON[z]);
      row.nameEl.prepend(icon);
      const now = s.colors[z];
      let picker: ColorComponent | null = null;
      row.addColorPicker((x) => {
        picker = x;
        if (isHex(now)) x.setValue(now);
        x.onChange((v) => {
          // 隠れている間の値は使わない
          if (!isHex(s.colors[z])) return;
          s.colors[z] = v;
          paint();
          saveSoon();
        });
      });
      const custom = (): void => void row.settingEl.toggleClass("is-custom", isHex(s.colors[z]));
      custom();
      row.addDropdown((x) => {
        x.addOption("", t("set.color.default"));
        for (const c of Object.keys(COLORS) as ColorName[]) x.addOption(c, t(`set.color.${c}`));
        x.addOption("custom", t("set.color.custom"));
        x.selectEl.ariaLabel = paired(t("set.colors"), ZONE_NAME[z]);
        x.setValue(isHex(now) ? "custom" : isColorName(now) ? now : "").onChange((v) => {
          // 自由に選ぶときは、今の色から始める
          if (v === "custom") {
            const hex = toHex(icon.win.getComputedStyle(icon).color);
            s.colors[z] = hex;
            picker?.setValue(hex);
          } else if (v) s.colors[z] = v;
          else delete s.colors[z];
          custom();
          paint();
          void this.save();
        });
      });
    }
  }
  /** 項目が増減する設定を変えたとき。見ていた位置を保つ */
  private redraw(): void {
    const { scrollTop } = this.containerEl;
    this.display();
    this.containerEl.scrollTop = scrollTop;
  }
  display(): void {
    const { containerEl: el, settings: s, save } = this;
    const ctl = this.ctl();
    el.empty();
    const head = (k: Key): void => void new Setting(el).setName(t(k)).setHeading();
    const flag = (k: Flag, name: Key, desc?: Key): void => void new Setting(el).setName(t(name)).setDesc(desc ? t(desc) : "").addToggle((x) => x.setValue(s[k]).onChange((v) => {
      s[k] = v;
      void save();
    }));
    const num = (k: Num, name: Key, min: number, max: number, desc?: Key): void => void new Setting(el).setName(t(name)).setDesc(desc ? t(desc) : "").addText((x) => {
      x.inputEl.type = "number";
      x.inputEl.min = String(min);
      x.inputEl.max = String(max);
      x.setValue(String(s[k]));
      // 入力の途中の値（消して空になった間など）を設定にしない
      x.inputEl.addEventListener("change", () => {
        const n = Math.round(Number(x.getValue()));
        if (x.getValue().trim() !== "" && Number.isFinite(n)) (s as Record<Num, number>)[k] = Math.min(max, Math.max(min, n));
        x.setValue(String(s[k]));
        void save();
      });
    });
    const paths = (k: "transparent" | "unmanaged", name: Key, desc: Key): void => void new Setting(el).setName(t(name)).setDesc(t(desc)).addTextArea((x) => {
      x.setValue(s[k].join("\n"));
      x.inputEl.rows = 3;
      x.inputEl.addEventListener("change", () => {
        s[k] = lines(x.getValue());
        if (k === "transparent" && !s.transparent.includes(s.looseFolder)) s.looseFolder = "";
        void save().then(() => this.redraw());
      });
    });

    head("set.zones");
    new Setting(el).setName(t("setup.title")).setDesc(t("set.setup.d")).addButton((b) => b.setButtonText(t("open")).setCta().setDisabled(!ctl).onClick(() => ctl?.shell.openSetup(() => this.redraw())));
    new Setting(el).setName(t("set.sync")).setDesc(t("set.sync.d"));
    paths("transparent", "set.transparent", "set.transparent.d");
    paths("unmanaged", "set.unmanaged", "set.unmanaged.d");
    new Setting(el).setName(t("set.loose")).setDesc(t("set.loose.d")).addDropdown((x) => {
      x.addOption("", "/");
      for (const p of s.transparent) x.addOption(p, p);
      x.setValue(s.looseFolder).onChange((v) => {
        s.looseFolder = v;
        void save();
      });
    });
    new Setting(el).setName(t("set.naming")).addDropdown((x) => x.addOption("slug", t("set.naming.slug")).addOption("uuid", t("set.naming.uuid")).setValue(s.naming).onChange((v) => {
      s.naming = v === "uuid" ? "uuid" : "slug";
      void save();
    }));

    head("set.projects");
    num("leaseDays", "set.lease", 1, 36500);
    num("wipLimit", "set.wip", 0, 99, "set.wip.d");
    num("graceDays", "set.grace", 0, 90);
    num("threshold", "set.threshold", 0, 100000, "set.threshold.d");
    flag("novelty", "set.novelty");
    new Setting(el).setName(t("set.templates")).addText((x) => x.setValue(s.templateFolder).onChange((v) => {
      s.templateFolder = v.trim().replace(/^\/+|\/+$/g, "");
      void save();
    }));

    head("set.remind");
    new Setting(el).setName(t("set.remindOn")).setDesc(t("set.remindOn.d")).addToggle((x) => x.setValue(s.remind).onChange((v) => {
      s.remind = v;
      void save();
      this.redraw();
    }));
    if (s.remind) {
      new Setting(el).setName(t("set.remindDays")).setDesc(t("set.remindDays.d")).addText((x) => {
        x.setValue(s.remindDays.join(", "));
        x.inputEl.addEventListener("change", () => {
          s.remindDays = parseDays(x.getValue());
          x.setValue(s.remindDays.join(", "));
          void save();
        });
      });
      flag("remindOverdue", "set.remindOverdue");
    }
    new Setting(el).setName(t("set.remindTime")).setDesc(t("set.remindTime.d")).addText((x) => {
      x.inputEl.type = "time";
      x.setValue(s.remindTime);
      x.inputEl.addEventListener("change", () => {
        if (isTime(x.getValue())) s.remindTime = x.getValue();
        x.setValue(s.remindTime);
        void save();
      });
    });
    if (!Platform.isMobile) new Setting(el).setName(t("set.systemNotify")).setDesc(t("set.systemNotify.d")).addButton((b) => b.setButtonText(t("set.systemNotify.try")).onClick(() => {
      if (!systemNotice("Folder Zones", t("set.systemNotify.sample"), () => undefined)) ctl?.toast(t("set.systemNotify.off"));
    })).addToggle((x) => x.setValue(s.systemNotify).onChange((v) => {
      s.systemNotify = v;
      void save();
    }));

    head("set.archive");
    num("pinDepth", "set.pinDepth", 0, 3);
    flag("dehydrate", "set.dehydrate", "set.dehydrate.d");
    num("dehydrateDays", "set.dehydrateDays", 1, 3650);
    flag("gc", "set.gc", "set.gc.d");
    new Setting(el).setName(t("set.trash")).addDropdown((x) => {
      x.addOption("0", t("set.never")).addOption("30", t("set.days", { n: 30 })).addOption("90", t("set.days", { n: 90 }));
      x.setValue(String(s.autoPurgeDays)).onChange((v) => {
        s.autoPurgeDays = v === "30" ? 30 : v === "90" ? 90 : 0;
        void save();
      });
    });

    head("set.look");
    new Setting(el).setName(t("set.homeAs")).setDesc(t("set.homeAs.d")).addDropdown((x) => {
      for (const k of ["none", "start", "always"] as const) x.addOption(k, t(`set.homeAs.${k}`));
      x.setValue(s.homeAs).onChange((v) => {
        s.homeAs = v === "start" || v === "always" ? v : "none";
        void save();
      });
    });
    new Setting(el).setName(t("set.treeFirst")).setDesc(t("set.treeFirst.d")).addToggle((x) => x.setValue(s.treeFirst).onChange((v) => {
      s.treeFirst = v;
      void save();
    }));
    new Setting(el).setName(t("set.colors")).setDesc(s.zoneColors ? t("set.color.d") : "").addToggle((x) => x.setValue(s.zoneColors).onChange((v) => {
      s.zoneColors = v;
      void save();
      this.redraw();
    }));
    if (s.zoneColors) this.colors();
    flag("zoneNotes", "set.notes");
    new Setting(el).setName(t("set.dates")).setDesc(t("set.dates.d")).addDropdown((x) => {
      for (const f of DATE_FORMATS) x.addOption(f, t(`set.dates.${f}`, { x: day(Date.now(), f) }));
      x.setValue(DATE_FORMATS.includes(s.dateFormat) ? s.dateFormat : "auto").onChange((v) => {
        s.dateFormat = DATE_FORMATS.find((f) => f === v) ?? "auto";
        void save();
      });
    });
    flag("foldersFirst", "set.foldersFirst");
    flag("openAfterCreate", "set.openAfter");
    flag("autoPanel", "set.autoPanel");
    flag("treeFollow", "set.follow");
    flag("treeRefs", "set.refs");

    head("set.trial");
    el.createEl("p", { text: t("set.trial.d"), cls: "setting-item-description" });
    const signal = (k: keyof Settings["signals"], name: Key, desc = ""): void => void new Setting(el).setName(t(name)).setDesc(desc).addToggle((x) => x.setValue(s.signals[k]).onChange((v) => {
      s.signals[k] = v;
      void save();
    }));
    signal("recency", "set.recency");
    signal("spread", "set.spread");
    const c = ctl?.shell.search.tally() ?? { A: 0, B: 0 };
    const v = ctl?.shell.search.verdict();
    signal("compare", "set.compare", t("set.compare.d", { ...c, verdict: v ? t(`set.verdict.${v}`) : "" }));

    if (!ctl) return;
    head("set.data");
    const action = (name: Key, desc: string, run: () => Promise<void>, danger = false): void => void new Setting(el).setName(t(name)).setDesc(desc).addButton((b) => {
      b.setButtonText(t("ok")).onClick(() => void run());
      if (danger) b.setWarning();
    });
    if (s.transparent.length) action("set.flatten", t("set.flatten.d"), async () => {
      const r = await ctl.guard(async () => {
        const out = { moved: 0, before: 0, after: 0 };
        for (const [i, p] of s.transparent.entries()) {
          const x = await flatten(ctl.z, p);
          out.moved += x.moved;
          if (i === 0) out.before = x.before.resolved;
          out.after = x.after.resolved;
        }
        return out;
      });
      if (r) ctl.toast(t("set.flatten.done", { n: r.moved, before: r.before, after: r.after }));
      ctl.z.scan();
      ctl.z.emit();
    });
    action("cmd.export", t("export.text"), () => exportDialog(ctl));
    action("cmd.strip", "", () => stripDialog(ctl), true);

    head("set.devices");
    el.createEl("p", { text: t("set.retire.d"), cls: "setting-item-description" });
    const devices = ctl.z.engine.devices();
    if (!devices.length) el.createEl("p", { text: t("set.noDevices"), cls: "folder-zones-note" });
    for (const d of devices) {
      const row = new Setting(el).setName(t("set.device", { dev: d.dev, at: day(d.lastSeen) }));
      if (d.me) row.setDesc(t("set.device.me"));
      else if (d.cut !== null) row.setDesc(t("set.device.retired"));
      else row.addButton((b) => b.setButtonText(t("set.retire")).setWarning().onClick(async () => {
        const r = await ctl.guard(() => ctl.z.engine.retire(d.dev));
        if (r && !r.ok) ctl.toast(ctl.why({ code: r.rejection.reason }));
        this.redraw();
      }));
    }
  }
}
