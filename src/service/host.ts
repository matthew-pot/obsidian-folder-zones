import type { Fm } from "../core/note";

export interface FileEntry { path: string; folder: boolean; ctime: number; mtime: number; size: number }
export interface LinkRef { path: string | null; embed: boolean; text: string }
/** Vault とのやり取り。Obsidian の実装と、模擬環境の実装がある */
export interface Host {
  readonly configDir: string;
  now(): number;
  list(): FileEntry[];
  entry(path: string): FileEntry | null;
  /** 索引済みの frontmatter。まだ読まれていなければ null */
  fm(path: string): Fm | null;
  /** 索引が済んでいるか。済んでいないファイルは、識別子が無いとは判断しない */
  indexed(path: string): boolean;
  read(path: string): Promise<Uint8Array>;
  /** 既にあるファイルは上書きする。親のフォルダは作る */
  write(path: string, data: Uint8Array): Promise<void>;
  mkdir(path: string): Promise<void>;
  editFm(path: string, fn: (fm: Fm) => void): Promise<void>;
  /** 利用者の設定に従ってリンクを書き換えながら動かす */
  rename(from: string, to: string): Promise<void>;
  trash(path: string): Promise<void>;
  links(path: string): LinkRef[];
  resolve(link: string, source: string): string | null;
  /** [[ ]] の中に書く文字列 */
  linkText(target: string, source: string): string;
  /** 読めないか、キーと値の形でなければ null */
  parseYaml(text: string): Fm | null;
  stringifyYaml(fm: Fm): string;
  bodyTags(path: string): string[];
}
