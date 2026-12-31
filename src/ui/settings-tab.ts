import { Platform, PluginSettingTab, Setting, debounce, requireApiVersion, setIcon, type App, type ButtonComponent, type ColorComponent, type Plugin, type SettingDefinitionItem } from "obsidian";
import { COLORS, colorProps, isColorName, isHex, toHex, type ColorName } from "../core/colors";
import { DATE_FORMATS } from "../core/dates";
import { isTime, parseDays } from "../core/remind";
import { ZONES } from "../core/types";
import { ZONE_NAME, aside, day, paired, t, type Key } from "../i18n";
import type { Settings } from "../service/settings";
import { flatten } from "../service/setup";
import { canDue, missingSubs, prune, recordOf } from "../service/subfolders";
import type { Ctl } from "./ctl";
import { exportDialog, stripDialog } from "./dialogs";
import { pick } from "./modals";
import { ZONE_ICON } from "./places";
import { systemNotice } from "./remind";
import { lines } from "./setup";

type Flag = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];
type Num = { [K in keyof Settings]: Settings[K] extends number ? K : never }[keyof Settings];
interface Line { name: string; desc: string; searchable: boolean; render: (row: Setting) => void }
interface Part { heading: string; items: Line[] }
/** 消す操作のボタン。setDestructive は 1.13 から */
function danger(b: ButtonComponent): void {
  if (requireApiVersion("1.13.0")) b.setDestructive();
  else b.buttonEl.addClass("mod-warning");
}

export class SettingsTab extends PluginSettingTab {
  constructor(app: App, plugin: Plugin, private readonly settings: Settings, private readonly ctl: () => Ctl | null, private readonly save: () => Promise<void>) {
    super(app, plugin);
  }
  /** ゾーンごとの色。左のアイコンが見本になる */
  private colors(add: (name: string, desc: string, render: (row: Setting) => void) => void): void {
    const s = this.settings;
    // 色を動かしている間は続けて呼ばれるので、保存はまとめる
    const saveSoon = debounce(() => void this.save(), 300, true);
    for (const z of ZONES) add(ZONE_NAME[z], "", (row) => {
      row.setClass("folder-zones-color-row").setClass("folder-zones-colored");
      const paint = (): void => row.settingEl.setCssProps(colorProps(s.colors));
      paint();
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
    });
  }
  /** 項目が増減する設定を変えたとき。見ていた位置を保つ */
  private redraw(): void {
    const { scrollTop } = this.containerEl;
    if (requireApiVersion("1.13.0")) this.update();
    else this.draw();
    this.containerEl.scrollTop = scrollTop;
  }
  /** 1.13 以降はこれを Obsidian が描き、設定の検索にも使う */
  getSettingDefinitions(): SettingDefinitionItem[] {
    return this.parts().map((p) => ({ type: "group", ...p }));
  }
  /** 1.13 より前の Obsidian だけが呼ぶ */
  display(): void {
    this.draw();
  }
  private draw(): void {
    const { containerEl: el } = this;
    el.empty();
    for (const p of this.parts()) {
      new Setting(el).setName(p.heading).setHeading();
      for (const x of p.items) x.render(new Setting(el).setName(x.name).setDesc(x.desc));
    }
  }
  private parts(): Part[] {
    const { settings: s, save } = this;
    const ctl = this.ctl();
    const parts: Part[] = [];
    const head = (k: Key): void => void parts.push({ heading: t(k), items: [] });
    const add = (name: string, desc: string, render: (row: Setting) => void): void => void parts.at(-1)?.items.push({ name, desc, searchable: true, render });
    const note = (text: string): void => void parts.at(-1)?.items.push({ name: "", desc: text, searchable: false, render: () => undefined });
    const flag = (k: Flag, name: Key, desc?: Key): void => void add(t(name), desc ? t(desc) : "", (row) => void row.addToggle((x) => x.setValue(s[k]).onChange((v) => {
      s[k] = v;
      void save();
    })));
    const num = (k: Num, name: Key, min: number, max: number, desc?: Key): void => void add(t(name), desc ? t(desc) : "", (row) => void row.addText((x) => {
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
    }));
    const paths = (k: "transparent" | "unmanaged", name: Key, desc: Key): void => void add(t(name), t(desc), (row) => void row.addTextArea((x) => {
      x.setValue(s[k].join("\n"));
      x.inputEl.rows = 3;
      x.inputEl.addEventListener("change", () => {
        s[k] = lines(x.getValue());
        if (k === "transparent" && !s.transparent.includes(s.looseFolder)) s.looseFolder = "";
        void save().then(() => this.redraw());
      });
    }));

    head("set.zones");
    add(t("setup.title"), t("set.setup.d"), (row) => void row.addButton((b) => b.setButtonText(t("open")).setCta().setDisabled(!ctl).onClick(() => ctl?.shell.openSetup(() => this.redraw()))));
    add(t("set.sync"), t("set.sync.d"), () => undefined);
    paths("transparent", "set.transparent", "set.transparent.d");
    paths("unmanaged", "set.unmanaged", "set.unmanaged.d");
    add(t("set.loose"), t("set.loose.d"), (row) => void row.addDropdown((x) => {
      x.addOption("", "/");
      for (const p of s.transparent) x.addOption(p, p);
      x.setValue(s.looseFolder).onChange((v) => {
        s.looseFolder = v;
        void save();
      });
    }));
    add(t("set.naming"), "", (row) => void row.addDropdown((x) => x.addOption("slug", t("set.naming.slug")).addOption("uuid", t("set.naming.uuid")).setValue(s.naming).onChange((v) => {
      s.naming = v === "uuid" ? "uuid" : "slug";
      void save();
    })));

    head("set.projects");
    num("leaseDays", "set.lease", 1, 36500);
    num("wipLimit", "set.wip", 0, 99, "set.wip.d");
    num("graceDays", "set.grace", 0, 90);
    num("threshold", "set.threshold", 0, 100000, "set.threshold.d");
    flag("novelty", "set.novelty");
    add(t("set.templates"), "", (row) => void row.addText((x) => x.setValue(s.templateFolder).onChange((v) => {
      s.templateFolder = v.trim().replace(/^\/+|\/+$/g, "");
      void save();
    })));

    head("set.remind");
    add(t("set.remindOn"), t("set.remindOn.d"), (row) => void row.addToggle((x) => x.setValue(s.remind).onChange((v) => {
      s.remind = v;
      void save();
      this.redraw();
    })));
    if (s.remind) {
      add(t("set.remindDays"), t("set.remindDays.d"), (row) => void row.addText((x) => {
        x.setValue(s.remindDays.join(", "));
        x.inputEl.addEventListener("change", () => {
          s.remindDays = parseDays(x.getValue());
          x.setValue(s.remindDays.join(", "));
          void save();
        });
      }));
      flag("remindOverdue", "set.remindOverdue");
    }
    add(t("set.remindTime"), t("set.remindTime.d"), (row) => void row.addText((x) => {
      x.inputEl.type = "time";
      x.setValue(s.remindTime);
      x.inputEl.addEventListener("change", () => {
        if (isTime(x.getValue())) s.remindTime = x.getValue();
        x.setValue(s.remindTime);
        void save();
      });
    }));
    if (!Platform.isMobile) add(t("set.systemNotify"), t("set.systemNotify.d"), (row) => void row.addButton((b) => b.setButtonText(t("set.systemNotify.try")).onClick(() => {
      if (!systemNotice("Folder Zones", t("set.systemNotify.sample"), () => undefined)) ctl?.toast(t("set.systemNotify.off"));
    })).addToggle((x) => x.setValue(s.systemNotify).onChange((v) => {
      s.systemNotify = v;
      void save();
    })));

    // 行方の分からないサブフォルダの期限。選び直すか、消すかは利用者が決める
    if (ctl) for (const x of missingSubs(ctl.z)) add(x.path + (x.due === undefined ? "" : aside(day(x.due))), t("lost.d"), (row) => void row.addButton((b) => b.setButtonText(t("lost.pick")).onClick(async () => {
      const free = ctl.z.host.list().flatMap((f) => (f.folder ? (ctl.z.item(f) ?? []) : [])).filter((i) => canDue(ctl.z, i) && !recordOf(s, i.path));
      const path = await pick(this.app, free.map((i) => ({ label: i.name, detail: i.path, value: i.path })), t("lost.pick"));
      const now = s.subfolders[x.id];
      if (path === null || !now) return;
      now.path = path;
      await save();
      this.redraw();
    })).addButton((b) => {
      b.setButtonText(t("delete")).onClick(async () => {
        delete s.subfolders[x.id];
        s.reminders = s.reminders.filter((r) => r.obj !== x.id);
        prune(s);
        await save();
        this.redraw();
      });
      danger(b);
    }));

    head("set.archive");
    num("pinDepth", "set.pinDepth", 0, 3);
    flag("dehydrate", "set.dehydrate", "set.dehydrate.d");
    num("dehydrateDays", "set.dehydrateDays", 1, 3650);
    flag("gc", "set.gc", "set.gc.d");
    add(t("set.trash"), "", (row) => void row.addDropdown((x) => {
      x.addOption("0", t("set.never")).addOption("30", t("set.days", { n: 30 })).addOption("90", t("set.days", { n: 90 }));
      x.setValue(String(s.autoPurgeDays)).onChange((v) => {
        s.autoPurgeDays = v === "30" ? 30 : v === "90" ? 90 : 0;
        void save();
      });
    }));

    head("set.look");
    add(t("set.homeAs"), t("set.homeAs.d"), (row) => void row.addDropdown((x) => {
      for (const k of ["none", "start", "always"] as const) x.addOption(k, t(`set.homeAs.${k}`));
      x.setValue(s.homeAs).onChange((v) => {
        s.homeAs = v === "start" || v === "always" ? v : "none";
        void save();
      });
    }));
    add(t("set.treeFirst"), t("set.treeFirst.d"), (row) => void row.addToggle((x) => x.setValue(s.treeFirst).onChange((v) => {
      s.treeFirst = v;
      void save();
    })));
    add(t("set.colors"), s.zoneColors ? t("set.color.d") : "", (row) => void row.addToggle((x) => x.setValue(s.zoneColors).onChange((v) => {
      s.zoneColors = v;
      void save();
      this.redraw();
    })));
    if (s.zoneColors) this.colors(add);
    flag("zoneNotes", "set.notes");
    add(t("set.dates"), t("set.dates.d"), (row) => void row.addDropdown((x) => {
      for (const f of DATE_FORMATS) x.addOption(f, t(`set.dates.${f}`, { x: day(Date.now(), f) }));
      x.setValue(DATE_FORMATS.includes(s.dateFormat) ? s.dateFormat : "auto").onChange((v) => {
        s.dateFormat = DATE_FORMATS.find((f) => f === v) ?? "auto";
        void save();
      });
    }));
    flag("foldersFirst", "set.foldersFirst");
    flag("openAfterCreate", "set.openAfter");
    flag("autoPanel", "set.autoPanel");
    flag("treeFollow", "set.follow");
    flag("treeRefs", "set.refs");

    head("set.trial");
    note(t("set.trial.d"));
    const signal = (k: keyof Settings["signals"], name: Key, desc = ""): void => void add(t(name), desc, (row) => void row.addToggle((x) => x.setValue(s.signals[k]).onChange((v) => {
      s.signals[k] = v;
      void save();
    })));
    signal("recency", "set.recency");
    signal("spread", "set.spread");
    const c = ctl?.shell.search.tally() ?? { A: 0, B: 0 };
    const v = ctl?.shell.search.verdict();
    signal("compare", "set.compare", t("set.compare.d", { ...c, verdict: v ? t(`set.verdict.${v}`) : "" }));

    if (!ctl) return parts;
    head("set.data");
    const action = (name: Key, desc: string, run: () => Promise<void>, hard = false): void => void add(t(name), desc, (row) => void row.addButton((b) => {
      b.setButtonText(t("ok")).onClick(() => void run());
      if (hard) danger(b);
    }));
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
    note(t("set.retire.d"));
    const devices = ctl.z.engine.devices();
    if (!devices.length) note(t("set.noDevices"));
    for (const d of devices) {
      add(t("set.device", { dev: d.dev, at: day(d.lastSeen) }), d.me ? t("set.device.me") : d.cut !== null ? t("set.device.retired") : "", (row) => {
        if (d.me || d.cut !== null) return;
        row.addButton((b) => {
          danger(b.setButtonText(t("set.retire")).onClick(async () => {
            const r = await ctl.guard(() => ctl.z.engine.retire(d.dev));
            if (r && !r.ok) ctl.toast(ctl.why({ code: r.rejection.reason }));
            this.redraw();
          }));
        });
      });
    }
    return parts;
  }
}
