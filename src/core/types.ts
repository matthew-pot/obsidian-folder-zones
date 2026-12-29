export type ZoneState = "INBOX" | "PROJECT" | "AREA" | "RESOURCE" | "ARCHIVE";
export type State = ZoneState | "MEMBER";
export type OpenState = Exclude<ZoneState, "ARCHIVE">;
export type Kind = "NOTE" | "FOLDER";
export type Rel = "PART_OF" | "GOVERNED_BY" | "DEPENDS_ON" | "FORKED_FROM";
export type Outcome = "DONE" | "DROPPED";
export type PinVia = "EDGE" | "BODY_LINK" | "EMBED";
export type Zone = "projects" | "areas" | "resources" | "archives" | "unsorted";

export const ZONES: Zone[] = ["projects", "areas", "resources", "archives", "unsorted"];
export const ZONE_STATE: Record<Zone, ZoneState> = {
  projects: "PROJECT", areas: "AREA", resources: "RESOURCE", archives: "ARCHIVE", unsorted: "INBOX",
};
export const STATE_ZONE: Record<ZoneState, Zone> = {
  PROJECT: "projects", AREA: "areas", RESOURCE: "resources", ARCHIVE: "archives", INBOX: "unsorted",
};

/** この版が扱える規則の版（§4.7） */
export const RULES = 1;
export const DAY = 86_400_000;

export interface ProjectAttrs {
  lease_until?: number | null;
  exit_criteria?: string | null;
  next_step?: string | null;
}
export interface Pin { target: string; hash: string; via: PinVia; depth: number }

export interface OpArgs {
  CREATE: ProjectAttrs & { kind: Kind; state: OpenState; title: string; path: string; container?: string; by?: "register" };
  PLACE: ProjectAttrs & { to: string | null; state?: OpenState; undo_of?: string };
  SET_ATTR: ProjectAttrs & { title?: string; renew?: boolean };
  TRANSITION: ProjectAttrs & { to: OpenState; undo_of?: string };
  LINK_ADD: { dst: string; rel: Exclude<Rel, "PART_OF">; base?: string };
  LINK_REMOVE: { dst: string; rel: Exclude<Rel, "PART_OF"> };
  FREEZE: { frozen_hash: string; members: Record<string, string>; pins: Pin[]; outcome?: Outcome };
  UNFREEZE: ProjectAttrs & { to: OpenState; undo_of?: string };
  DEHYDRATE: Record<string, never>;
  REHYDRATE: Record<string, never>;
  EDIT_SUMMARY: { amount: number };
  DISCARD: Record<string, never>;
  RESTORE: Record<string, never>;
  PURGE: { erase?: boolean };
  MERGE_BACK: { base: string };
  JOIN_DEVICE: { rules: number };
  RETIRE_DEVICE: { dev: string; cut_seq: number };
  ACK: { rules: number; attest?: string[] };
  UPGRADE_RULES: { to: number };
}
export type OpType = keyof OpArgs;
export type Seen = Record<string, [number, string]>;

export interface OpOf<T extends OpType> {
  v: 2;
  id: string;
  dev: string;
  seq: number;
  type: T;
  obj?: string;
  pre?: { state: State };
  args: OpArgs[T];
  seen: Seen;
  prev: string;
  crc: string;
}
export type Op = { [T in OpType]: OpOf<T> }[OpType];
/** ログの行そのもののハッシュを添えたもの */
export type LoggedOp = Op & { hash: string };

export interface Obj {
  id: string;
  kind: Kind;
  title: string;
  /** ノート以外のファイル（PDF・画像など）なら、記録された場所 */
  file: string | null;
  state: State;
  /** 所属する最上位フォルダに従った状態 */
  effective: ZoneState;
  container: string | null;
  archived_from: string | null;
  lease_until: number | null;
  exit_criteria: string | null;
  next_step: string | null;
  prev_container: string | null;
  archived_at: number | null;
  frozen_hash: string | null;
  stub: boolean;
  last_op: string;
  discarded_at: number | null;
  discarded_op: string | null;
  purged_at: number | null;
  energy: number;
  energy_at: number;
  created_at: number;
  grace_from: number;
}
