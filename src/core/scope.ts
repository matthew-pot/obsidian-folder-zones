import { basename, dirname, isInside, join, STORE } from "./paths";

/** どのフォルダをどう扱うか（§2.5） */
export interface ScopeConfig { transparent: string[]; unmanaged: string[]; configDir: string }
export type Placement =
  | { at: "unmanaged" }
  | { at: "transparent" }
  /** Vault の直下か透過フォルダの直下のファイル */
  | { at: "loose" }
  /** 最上位フォルダそのもの（sub が空）か、その中 */
  | { at: "top"; top: string; sub: string };

export function placement(path: string, folder: boolean, c: ScopeConfig): Placement {
  const managed = ![STORE, c.configDir, ".trash", ...c.unmanaged].some((u) => u && isInside(path, u)) && !path.split("/").some((s) => s.startsWith("."));
  if (!managed) return { at: "unmanaged" };
  let base = "";
  let rest = path;
  for (;;) {
    const head = rest.split("/")[0] ?? "";
    const next = join(base, head);
    if (!c.transparent.includes(next)) break;
    if (next === path) return { at: "transparent" };
    base = next;
    rest = path.slice(base.length + 1);
  }
  const [head = "", ...more] = rest.split("/");
  if (!more.length && !folder) return { at: "loose" };
  return { at: "top", top: join(base, head), sub: more.join("/") };
}
/** フォルダノートの既定の場所：フォルダと同じ名前 */
export const folderNotePath = (folder: string): string => join(folder, `${basename(folder)}.md`);
export { basename, dirname, isInside, join };
