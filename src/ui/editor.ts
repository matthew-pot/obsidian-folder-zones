import { EditorState, type ChangeSet, type Extension, type Transaction, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorEditorField, editorInfoField, MarkdownView, Notice, type WorkspaceLeaf } from "obsidian";
import { splitNote } from "../core/note";
import { utf8 } from "../core/util";
import { listed, t } from "../i18n";
import { forkForProject } from "../service/archive";
import type { Ctl } from "./ctl";
import { choose } from "./modals";

/** どの Project から開いたか。ペインを開いている間だけ覚える */
export class Contexts {
  private readonly map = new WeakMap<WorkspaceLeaf, { path: string; project: string; approved: boolean }>();
  set(leaf: WorkspaceLeaf, path: string, project: string): void {
    this.map.set(leaf, { path, project, approved: false });
  }
  get(leaf: WorkspaceLeaf | undefined, path: string): { project: string; approved: boolean } | null {
    const c = leaf ? this.map.get(leaf) : undefined;
    return c?.path === path ? c : null;
  }
  approve(leaf: WorkspaceLeaf): void {
    const c = this.map.get(leaf);
    if (c) c.approved = true;
  }
}
const pathOf = (s: EditorState): string | null => s.field(editorInfoField, false)?.file?.path ?? null;
export const isFrozen = (ctl: Ctl, path: string | null | undefined): boolean => {
  const o = path ? ctl.z.objAt(path) : null;
  return !!o && o.effective === "ARCHIVE" && o.purged_at === null;
};
const BY_USER = ["input", "delete", "move"];

export function editorExtensions(ctl: Ctl, contexts: Contexts): Extension[] {
  let asking = false;
  const guard = EditorState.transactionFilter.of((tr: Transaction): TransactionSpec | readonly TransactionSpec[] => {
    // テンプレートなど、プログラムによる変更では確認を出さない
    if (!tr.docChanged || !BY_USER.some((u) => tr.isUserEvent(u))) return tr;
    const path = pathOf(tr.startState);
    const info = tr.startState.field(editorInfoField, false);
    const leaf = info instanceof MarkdownView ? info.leaf : undefined;
    const c = path ? contexts.get(leaf, path) : null;
    const o = path ? ctl.z.objAt(path) : null;
    if (!leaf || !c || c.approved || o?.effective !== "RESOURCE" || ctl.z.model.users(o.id).length < 2) return tr;
    if (!asking) {
      asking = true;
      const view = tr.startState.field(editorEditorField, false);
      void askShared(ctl, contexts, leaf, o.id, c.project, tr.changes, tr.newDoc.toString(), view ?? null).finally(() => (asking = false));
    }
    return [];
  });
  return [guard, ...frozenExtensions(ctl)];
}
/** 凍結したノートを読み取り専用にする。CodeMirror は同じ拡張の値を使い回すので、凍結の状態が変わったら作り直す */
export function frozenExtensions(ctl: Ctl): Extension[] {
  return [
    EditorState.readOnly.compute([editorInfoField], (s) => isFrozen(ctl, pathOf(s))),
    EditorView.editable.compute([editorInfoField], (s) => !isFrozen(ctl, pathOf(s))),
  ];
}
async function askShared(ctl: Ctl, contexts: Contexts, leaf: WorkspaceLeaf, id: string, project: string, changes: ChangeSet, text: string, view: EditorView | null): Promise<void> {
  const { z } = ctl;
  const o = z.model.get(id);
  const p = z.model.get(project);
  if (!o || !p) return;
  const impact = z.model.impact(id);
  const a = await choose<"fork" | "shared">(ctl.app, {
    title: t("cow.title", { n: z.model.users(id).length }), lines: [t("cow.impact", { names: listed(impact.map((x) => x.title)) })],
    choices: [{ label: t("cow.shared"), value: "shared" }, { label: t("cow.fork"), value: "fork", cta: true }],
  });
  if (a === "shared") {
    contexts.approve(leaf);
    view?.dispatch({ changes });
    view?.focus();
  } else if (a === "fork") {
    const r = await ctl.guard(() => forkForProject(z, o, p, splitNote(utf8(text)).body));
    if (!r) return;
    if (!r.ok) return ctl.toast(ctl.why(r.reason));
    const f = ctl.app.vault.getFileByPath(r.path);
    if (f) await leaf.openFile(f);
  }
}
/** 閲覧モードなどのチェックボックスは、エディタを通らずにファイルを書き換える */
export function guardTasks(ctl: Ctl, e: MouseEvent): void {
  const box = (e.target as HTMLElement | null)?.closest?.(".task-list-item-checkbox");
  if (!box) return;
  for (const l of ctl.app.workspace.getLeavesOfType("markdown")) {
    if (!(l.view instanceof MarkdownView) || !l.view.containerEl.contains(box)) continue;
    if (!isFrozen(ctl, l.view.file?.path)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    new Notice(t("archive.lockedTask"));
  }
}
/** 標準の表示で開いたアーカイブに、埋め込みが現在の版であることを示す帯を出す */
export function frozenBanners(ctl: Ctl): void {
  for (const l of ctl.app.workspace.getLeavesOfType("markdown")) {
    if (!(l.view instanceof MarkdownView)) continue;
    const { view } = l;
    const had = view.containerEl.querySelector(":scope > .folder-zones-bar");
    const o = view.file ? ctl.z.objAt(view.file.path) : null;
    const rev = o && isFrozen(ctl, view.file?.path) ? o.frozen_hash : null;
    if (!o || !rev) {
      had?.remove();
      continue;
    }
    if (had?.getAttribute("data-rev") === rev) continue;
    had?.remove();
    const bar = createDiv({ cls: "folder-zones-bar", attr: { "data-rev": rev } });
    bar.createSpan({ cls: "folder-zones-bar-text", text: t(o.stub ? "panel.stub" : "archive.embedNow") });
    bar.createEl("button", { text: t("archive.openView") }).addEventListener("click", () => void ctl.openArchive(o.id, rev, view.leaf));
    view.contentEl.before(bar);
  }
}
