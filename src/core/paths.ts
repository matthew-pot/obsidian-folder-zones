export const STORE = "_folder-zones";
export const MAX_NAME_BYTES = 200;

export const dirname = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
export const basename = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
export const join = (...parts: string[]): string => parts.filter(Boolean).join("/");
export function extname(p: string): string {
  const b = basename(p);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(i + 1).toLowerCase() : "";
}
export const stem = (p: string): string => {
  const b = basename(p);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(0, i) : b;
};
export const isInside = (path: string, dir: string): boolean => dir === "" || path === dir || path.startsWith(dir + "/");

/** 題名からファイル名を作る（§2.1）。以後は題名を変えてもファイル名を変えない */
export function slugify(title: string): string {
  let s = title
    .normalize("NFC")
    // eslint-disable-next-line no-control-regex -- ファイル名に使えない制御文字を除くため
    .replace(/[[\]#^|\\/:*?"<>\u0000-\u001f]/g, "-")
    .replace(/^[\s\u3000.]+|[\s\u3000.]+$/g, "");
  const enc = new TextEncoder();
  while (enc.encode(s).length > MAX_NAME_BYTES) s = [...s].slice(0, -1).join("");
  return s || "Untitled";
}
/** 衝突は大文字小文字を同一視して判定し、-2、-3 を付ける */
export function uniquePath(dir: string, name: string, ext: string, exists: (pathLower: string) => boolean): string {
  for (let n = 1; ; n++) {
    const p = join(dir, name + (n > 1 ? `-${n}` : "") + (ext ? `.${ext}` : ""));
    if (!exists(p.toLowerCase())) return p;
  }
}
/** 同期で届いたパスを使う前の検査（§10.4） */
export function isSafePath(p: unknown, configDir = ".obsidian"): p is string {
  if (typeof p !== "string" || !p || p.length > 4096) return false;
  if (p.startsWith("/") || p.includes("\0") || p.includes("\\") || /^[a-z]:/i.test(p)) return false;
  if (p.split("/").some((x) => x === ".." || x === "." || x === "")) return false;
  return !isInside(p.toLowerCase(), configDir.toLowerCase()) && !isInside(p.toLowerCase(), STORE);
}
