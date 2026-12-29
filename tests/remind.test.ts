import { describe, expect, it } from "vitest";
import { check, parseDays, slots, type Reminder, type RemindRules, type Seen } from "../src/core/remind";

const at = (d: number, h = 0, m = 0): number => new Date(2030, 4, d, h, m).getTime();
const rules: RemindRules = { remind: true, remindDays: [3, 1, 0], remindTime: "09:00", remindOverdue: true };
const lease = new Date(2030, 4, 20, 23, 59, 59).getTime();
const one = [{ id: "a", lease }];

describe("期限のリマインダー", () => {
  it("決めた日の決めた時刻に、1回ずつ知らせる", () => {
    let seen: Seen | null = null;
    const said: string[] = [];
    for (let t = at(10); t < at(25); t += 30 * 60_000) {
      const r = check(one, [], rules, seen, t, t === at(10));
      seen = r.seen;
      for (const a of r.alerts) said.push(`${new Date(t).getDate()} ${new Date(t).getHours()} ${a.days}`);
    }
    expect(said).toEqual(["17 9 3", "19 9 1", "20 9 0", "21 9 -1"]);
  });
  it("閉じていた間の分は、次の起動で1回にまとめる。その後は繰り返さない", () => {
    const before = check(one, [], rules, null, at(10), true).seen;
    const r = check(one, [], rules, before, at(23, 12), true);
    expect(r.alerts).toEqual([{ obj: "a", days: -3 }]);
    expect(check(one, [], rules, r.seen, at(24), true).alerts).toEqual([]);
  });
  it("使っている間に作った期限や変えた期限では、過ぎた時刻の分を出さない", () => {
    const empty = check([], [], rules, null, at(19, 15), true).seen;
    const made = check(one, [], rules, empty, at(19, 15), false);
    expect(made.alerts).toEqual([]);
    expect(check(one, [], rules, made.seen, at(20, 9), false).alerts).toHaveLength(1);
    const moved = [{ id: "a", lease: at(21, 23) }];
    expect(check(moved, [], rules, made.seen, at(20, 10), false).alerts).toEqual([]);
  });
  it("切っているとき、期限が無いときは知らせない", () => {
    expect(check(one, [], { ...rules, remind: false }, null, at(20, 12), true).alerts).toEqual([]);
    expect(check([{ id: "a", lease: null }], [], rules, null, at(20, 12), true).alerts).toEqual([]);
    expect(slots(lease, { ...rules, remindDays: [], remindOverdue: false })).toEqual([]);
  });
});
describe("自分で置くリマインダー", () => {
  const mine: Reminder = { id: "r1", obj: "a", at: at(12, 15), note: "call" };
  const off = { ...rules, remind: false };
  it("時刻が来たら1回知らせ、しばらくしてから片付ける", () => {
    expect(check(one, [mine], off, null, at(12, 14), true).alerts).toEqual([]);
    const r = check(one, [mine], off, null, at(12, 15), false);
    expect(r.alerts).toEqual([{ obj: "a", days: 8, reminder: mine }]);
    expect(r.keep).toEqual([mine]);
    const later = check(one, [mine], off, r.seen, at(12, 16), false);
    expect(later.alerts).toEqual([]);
    expect(check(one, [mine], off, later.seen, at(20), false)).toMatchObject({ alerts: [], keep: [], seen: { done: [] } });
  });
  it("長く閉じていても失わない。Projects から出たものは知らせない", () => {
    expect(check(one, [mine], off, null, at(30), true).alerts).toHaveLength(1);
    expect(check([], [mine], off, null, at(13), true).alerts).toEqual([]);
    expect(check([], [mine], off, null, at(30), true).keep).toEqual([]);
  });
  it("期限の知らせと重なったら1つにまとめる", () => {
    const r = check(one, [{ ...mine, at: at(17, 9) }], rules, null, at(17, 9), true);
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0]?.reminder?.note).toBe("call");
  });
});
it("日数の入力を読む", () => {
  expect(parseDays("1、７, 3 3,0, 9999")).toEqual([7, 3, 1, 0]);
  expect(parseDays("")).toEqual([]);
});
