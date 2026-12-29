import { ZONES, ZONE_STATE, type ZoneState } from "../core/types";

export interface Query { text: string; archive: boolean; trash: boolean; asOf: number | null; states: ZoneState[] }
const NAMES: Record<string, ZoneState> = {
  ...Object.fromEntries(ZONES.map((z) => [z, ZONE_STATE[z]])), project: "PROJECT", area: "AREA", resource: "RESOURCE", archive: "ARCHIVE", inbox: "INBOX",
};
/** 検索の演算子（§9.3）。知らないものはそのまま検索語にする */
export function parseQuery(input: string): Query {
  const q: Query = { text: "", archive: false, trash: false, asOf: null, states: [] };
  const rest: string[] = [];
  for (const w of input.trim().split(/[\s\u3000]+/)) {
    const m = /^(in|state|as-of):(.+)$/i.exec(w);
    const [key, value] = [m?.[1]?.toLowerCase(), m?.[2]?.toLowerCase() ?? ""];
    const ym = /^(\d{4})-(\d{2})$/.exec(value);
    if (key === "in" && value === "archive") q.archive = true;
    else if (key === "in" && value === "trash") q.trash = true;
    else if (key === "state" && NAMES[value]) q.states.push(NAMES[value]);
    else if (key === "as-of" && ym && Number(ym[2]) >= 1 && Number(ym[2]) <= 12) q.asOf = new Date(Number(ym[1]), Number(ym[2]), 1).getTime() - 1;
    else rest.push(w);
  }
  if (q.states.includes("ARCHIVE")) q.archive = true;
  q.text = rest.join(" ");
  return q;
}
