import { Menu, type MenuItem } from "obsidian";
import { STATE_ZONE, ZONES } from "../core/types";
import { ZONE_NAME, paired, t } from "../i18n";
import { dehydrate, rehydrate } from "../service/archive";
import { staysInTrash, type Target } from "../service/moves";
import type { Ctl } from "./ctl";
import { mergeDialog, refactorDialog } from "./dialogs";
import { canDue } from "../service/subfolders";
import { editDue } from "./due";
import { RemindModal, ofFolder, ofProject } from "./remind";
import { ZONE_ICON, canAdd, locOf, type Loc, type Row } from "./places";

export interface Action { title: string; icon: string; run: () => unknown; group?: string; danger?: boolean; off?: string }
/** 貼り付け先。inside は、押した項目の中 */
export interface Spot { to: Target | null; loc: Loc | null; inside?: Target | null }
export function pasteActions(ctl: Ctl, spot: Spot): Action[] {
  const one = (target: Target): Action => {
    const v = ctl.pastable(target, spot.loc);
    return { group: "clip", title: v?.ok ? t("pasteTo", { what: v.text }) : t("paste"), icon: "clipboard-paste", run: () => ctl.paste(target, spot.loc), ...(v?.ok ? {} : { off: v?.text || t("paste") }) };
  };
  const out = spot.to ? [one(spot.to)] : [];
  const inside = spot.inside && ctl.pastable(spot.inside, spot.loc)?.ok ? one(spot.inside) : null;
  if (!inside || inside.title === out[0]?.title) return out;
  return out[0]?.off ? [inside] : [...out, inside];
}
/** 余白で右クリックしたときの「新しいフォルダ」。made には、作った場所を渡す */
export function newFolderActions(ctl: Ctl, loc: Loc | null, made?: (path: string) => void): Action[] {
  const at = loc && canAdd(ctl.z, loc);
  return at ? [{ group: "new", title: t("newFolder"), icon: "folder-plus", run: async () => {
    const path = await ctl.add(at, "folder");
    if (path !== null) made?.(path);
  } }] : [];
}
function copyActions(ctl: Ctl, rows: Row[], loc: Loc | null, cut: boolean): Action[] {
  return [
    ...(cut ? [{ group: "clip", title: t("cut"), icon: "scissors", run: () => ctl.copy(rows, loc, "move") }] : []),
    { group: "clip", title: t("copy"), icon: "clipboard-copy", run: () => ctl.copy(rows, loc, "copy") },
  ];
}
/** 選択中の項目にできること。右クリックのメニューと、サイドパネルの > で同じ一覧を使う */
export function actionsFor(ctl: Ctl, rows: Row[], loc: Loc | null, extra: { rename?: (r: Row) => void; spot?: Spot; unfold?: () => void; made?: (path: string) => void } = {}): Action[] {
  const items = rows.flatMap((r) => r.item ?? []);
  const i = items[0];
  const paste = extra.spot ? pasteActions(ctl, extra.spot) : [];
  // まとまりやゾーンの行
  const zone = rows.length === 1 ? rows[0]?.zone : undefined;
  if (zone) return [...newFolderActions(ctl, { kind: "zone", zone }, extra.made), ...paste];
  if (!i || items.length !== rows.length) return [...(rows.some((r) => r.item || r.group) ? copyActions(ctl, rows, loc, true) : []), ...paste];
  const one = items.length === 1;
  const z = ctl.z;
  const o = i.obj;
  const out: Action[] = [];
  const add = (group: string, title: string, icon: string, run: () => unknown, more: Partial<Action> = {}): void => void out.push({ group, title, icon, run, ...more });
  if (items.every((x) => x.obj && x.obj.discarded_at !== null)) {
    if (one && !i.missing && !i.folder) add("open", t("open"), "file-text", () => ctl.openPath(i.path, true));
    add("trash", t("restore"), "undo-2", () => ctl.restore(rows));
    add("trash", t("purge"), "trash-2", () => ctl.purge(rows), { danger: true });
    return out;
  }
  if (one && !i.missing) {
    add("open", i.md || i.folder ? t("open") : t("openFile"), "arrow-right", () => (i.folder ? ctl.openLoc(locOf(i)) : ctl.openItem(i, false, loc)));
    add("open", t("openTab"), "file-plus", () => ctl.openItem(i, true, loc));
    if (i.folder && o) add("open", t("openNote"), "file-text", () => ctl.openPath(z.path(o.id) ?? "", true));
  }
  if (items.every((x) => x.ref)) {
    if (one && o) add("ref", t("showOriginal"), "locate", () => ctl.openLoc(i.top && !i.root ? { kind: "folder", path: i.top } : { kind: "zone", zone: STATE_ZONE[o.effective] }));
    add("ref", t("unlink"), "unlink", () => ctl.trash(rows, loc));
    return [...out, ...copyActions(ctl, rows, loc, false), ...paste];
  }
  const inFrozen = items.some((x) => !x.root && x.state === "ARCHIVE");
  if (one && i.folder && !i.missing && i.state !== "ARCHIVE") add("new", t("newSubfolder"), "folder-plus", async () => {
    if (await ctl.addSubfolder(i)) extra.unfold?.();
  });
  if (!inFrozen) {
    for (const zone of ZONES) {
      const v = ctl.judge(rows, loc, { to: "zone", zone }, "move");
      const title = zone === "unsorted" ? t("unsort") : one && !i.root && i.folder ? paired(t("cutOut"), ZONE_NAME[zone]) : t("hint.zone", { to: ZONE_NAME[zone] });
      if (v.ok || items.every((x) => x.root)) add("zone", title, ZONE_ICON[zone], () => ctl.toZone(rows, zone, loc), v.ok ? {} : { off: v.text });
    }
    add("move", t("move"), "folder-input", () => ctl.moveDialog(rows, loc));
  }
  if (one && o && (o.state === "RESOURCE" || (o.state === "MEMBER" && o.effective === "RESOURCE"))) add("move", t("addRef"), "link", () => ctl.addReference(rows));
  out.push(...copyActions(ctl, rows, loc, !inFrozen), ...paste);
  if (items.every((x) => x.state !== "ARCHIVE")) {
    add("edit", t("duplicate"), "copy", () => ctl.duplicate(rows));
    if (one) add("edit", t("rename"), "pencil", () => (extra.rename ? extra.rename(rows[0] as Row) : ctl.renameDialog(i)));
    if (items.every((x) => !x.missing && (x.md || x.folder))) add("edit", t(items.every((x) => x.folder) ? "tag.addIn" : "tag.add"), "tag", () => ctl.addTag(rows));
  }
  if (one && o?.state === "PROJECT") {
    add("project", t("renew"), "calendar-plus", () => ctl.renew(o));
    add("project", t("remind"), "alarm-clock", () => new RemindModal(ctl, ofProject(o)).open());
    if (z.path(o.id) && o.file === null) add("project", t("refactor"), "scissors", () => refactorDialog(ctl, o));
  }
  if (one && canDue(z, i)) {
    add("project", t(i.due === undefined ? "due.set" : "due.change"), "calendar-plus", () => editDue(ctl, i));
    add("project", t("remind"), "alarm-clock", () => new RemindModal(ctl, ofFolder(ctl, i)).open());
  }
  if (one && o && z.model.forkBase(o.id) && o.effective !== "ARCHIVE") add("project", t("mergeBack"), "git-merge", () => mergeDialog(ctl, o));
  if (one && o?.state === "ARCHIVE" && i.root) {
    add("archive", t("fork"), "git-fork", () => ctl.fork(o));
    if (o.stub) add("archive", t("rehydrate"), "file-down", async () => ctl.finish(await ctl.guard(() => rehydrate(z, o)), t("rehydrate")));
    else if (ctl.settings.dehydrate && o.file === null) add("archive", t("dehydrate"), "file-archive", async () => ctl.finish(await ctl.guard(() => dehydrate(z, o, true)), t("dehydrate")));
  }
  if (!inFrozen) add("trash", items.every(staysInTrash) ? t("toTrash") : t("delete"), "trash", () => ctl.trash(rows, loc), { danger: true });
  return out;
}
export function fillMenu(menu: Menu, actions: Action[], prefix = ""): Menu {
  for (const a of actions) menu.addItem((m: MenuItem) => {
    m.setTitle(prefix + a.title).setIcon(a.icon).setSection(a.group ?? "folder-zones").onClick(() => void a.run());
    if (a.danger) m.setWarning(true);
    if (a.off) m.setDisabled(true);
  });
  return menu;
}
