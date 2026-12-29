import { basename, extname, isSafePath } from "./paths";

/** プロパティを書けるファイルか。PDF や画像には何も書き込まない */
export const isNote = (path: string): boolean => extname(path) === "md";

// ノート以外のファイルは識別子を中に書けない。操作の title に場所を入れて、記録の側で覚える。
// 状態の計算（reducer）からは普通のタイトルに見えるので、規則の版は変わらない
const MARK = "\u001ffile:";
export const fileTitle = (path: string): string => MARK + path;
/** 記録された場所。ノートのタイトルなら null */
export function fileOf(title: string): string | null {
  if (!title.startsWith(MARK)) return null;
  const p = title.slice(MARK.length);
  return isSafePath(p) && !isNote(p) ? p : null;
}
export const shownTitle = (title: string): string => (title.startsWith(MARK) ? basename(title.slice(MARK.length)) : title);
