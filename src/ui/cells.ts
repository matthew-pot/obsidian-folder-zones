import { setIcon, type ItemView } from "obsidian";
import { idTime } from "../core/hlc";
import { DAY, STATE_ZONE } from "../core/types";
import { ZONE_NAME, day, monthLabel, t } from "../i18n";
import type { Zones } from "../service/zones";
import { badges, dueOf, GROUP_ICON, iconOf, ZONE_ICON, type Badge, type Row } from "./places";

/** 場所を移ったとき、タブと見出しの名前を合わせる（公開の口が無いため、あれば呼ぶ） */
export function refreshTitle(v: ItemView): void {
  (v.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
  (v as unknown as { titleEl?: HTMLElement }).titleEl?.setText(v.getDisplayText());
}
export function badgeText(b: Badge): { text: string; cls: string; icon?: string } {
  switch (b.kind) {
    case "left": return { text: t("badge.left", { n: b.n }), cls: b.n <= 3 ? "is-soon" : "" };
    case "today": return { text: t("badge.today"), cls: "is-soon" };
    case "overdue": return { text: t("badge.overdue", { n: b.n }), cls: "is-overdue", icon: "alarm-clock" };
    case "stale": return { text: t("badge.stale"), cls: "is-stale", icon: "hourglass" };
    case "projects": return { text: t("badge.projects", { n: b.n }), cls: "" };
    case "refs": return { text: `ref: ${b.n}`, cls: "" };
    case "items": return { text: t("badge.items", { n: b.n }), cls: "" };
    case "missing": return { text: t("badge.missing"), cls: "", icon: "cloud-download" };
    case "archived": return { text: day(b.at), cls: "" };
    case "ext": return { text: b.text, cls: "" };
  }
}
/** 名前のすぐ横に出す期限の日付。残りの日数は putBadges が出す */
export function putDue(el: HTMLElement, name: HTMLElement, r: Row, z: Zones): void {
  const due = dueOf(r);
  if (due === null) return;
  const left = leftOf(z, r);
  name.addClass("is-dated");
  el.createSpan({ cls: `folder-zones-due ${left ? badgeText(left).cls : ""}`, text: day(due) });
}
const leftOf = (z: Zones, r: Row): Badge | undefined => (r.item ? badges(z, r.item).find((b) => b.kind === "left" || b.kind === "today" || b.kind === "overdue") : undefined);
/** 読み上げと、切れた名前や隠れた期限を見せる説明に使う。z を渡すと、残りの日数も添える */
export function labelOf(r: Row, z?: Zones): string {
  const due = dueOf(r);
  if (due === null) return nameOf(r);
  const left = z ? leftOf(z, r) : undefined;
  return left ? t("name.dueLeft", { name: nameOf(r), date: day(due), left: badgeText(left).text }) : t("name.due", { name: nameOf(r), date: day(due) });
}
export function putBadges(el: HTMLElement, z: Zones, r: Row, tile = false): void {
  if (r.group) return void el.createSpan({ text: t("badge.items", { n: r.group.count }) });
  if (r.count !== undefined) return void el.createSpan({ text: String(r.count) });
  if (!r.item) return;
  const due = tile ? dueOf(r) : null;
  for (const b of badges(z, r.item)) {
    const x = badgeText(b);
    // アイコンの下は狭いので、残りの日数の代わりに日付を出す。色は同じ
    if (due !== null && (b.kind === "left" || b.kind === "today" || b.kind === "overdue")) x.text = day(due);
    const s = el.createSpan({ cls: `folder-zones-badge ${x.cls}` });
    if (x.icon) setIcon(s.createSpan({ cls: "folder-zones-badge-icon" }), x.icon);
    if (b.kind !== "missing") s.createSpan({ text: x.text });
    else s.ariaLabel = x.text;
  }
}
export function putIcon(el: HTMLElement, r: Row): void {
  const zone = r.zone ?? r.group?.zone ?? (r.item ? STATE_ZONE[r.item.state] : null);
  const s = el.createSpan({ cls: `folder-zones-icon${zone && (r.zone || r.item?.root) ? ` is-${zone}` : ""}` });
  setIcon(s, r.zone ? ZONE_ICON[r.zone] : r.group ? GROUP_ICON[r.group.by] : r.item ? iconOf(r.item) : "file");
  if (r.item?.ref) setIcon(s.createSpan({ cls: "folder-zones-ref-mark" }), "arrow-up-right");
  if (r.item && !r.item.root && r.item.state === "ARCHIVE" && r.item.folder) setIcon(s.createSpan({ cls: "folder-zones-ref-mark" }), "lock");
}
export const nameOf = (r: Row): string => (r.zone ? ZONE_NAME[r.zone] : r.group ? (r.group.label ? (r.group.by === "tag" ? `#${r.group.label}` : r.group.by === "month" ? monthLabel(r.group.label) : r.group.label) : t(r.group.by === "area" ? "noArea" : "untagged")) : (r.item?.name ?? ""));

export type Col = "state" | "extra" | "mtime" | "tags" | "discarded";
export function putColumn(el: HTMLElement, z: Zones, r: Row, c: Col, now: number): void {
  const i = r.item;
  if (!i) return;
  if (c === "state") el.setText(i.obj && (i.obj.discarded_at !== null || i.root) ? ZONE_NAME[STATE_ZONE[i.obj.effective]] : i.root ? "Unsorted" : "");
  else if (c === "extra") putBadges(el, z, r);
  else if (c === "mtime") el.setText(i.mtime ? (now - i.mtime < DAY ? new Date(i.mtime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : day(i.mtime)) : "");
  else if (c === "tags") el.setText(z.tags(i).map((x) => `#${x}`).join(" "));
  else if (i.obj?.discarded_op) el.setText(day(idTime(i.obj.discarded_op)));
}
