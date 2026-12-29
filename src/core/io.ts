/** 同期ストア（_folder-zones/）の読み書き。模擬環境では差し替える */
export interface StoreIO {
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, data: Uint8Array): Promise<void>;
  append(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** 直下の名前。フォルダが無ければ空 */
  list(dir: string): Promise<{ files: string[]; folders: string[] }>;
  stat(path: string): Promise<{ size: number; mtime: number } | null>;
}
/** 端末ローカルの小さな値（同期しない） */
export interface LocalStore {
  get<T>(key: string): T | null;
  set(key: string, value: unknown): void;
}
