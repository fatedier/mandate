import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { CalendarStore, type CalendarEntryRow } from "../src/server/modules/calendar/calendar-store.js";

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function store(): CalendarStore {
  env = freshStoresEnv("md-calendar-store-");
  return new CalendarStore(env.store.db);
}

function entry(id: string, over: Partial<CalendarEntryRow> = {}): CalendarEntryRow {
  return {
    id, title: `Title ${id}`, note: `Note ${id}`, atMs: null, cron: "0 9 * * 1", timezone: "Asia/Singapore", untilDay: null,
    pausedAt: null, pausedBy: null, skips: [], nextDueMs: 1_000, createdAt: 10, updatedAt: 10, deletedAt: null, deletedBy: null,
    ...over
  };
}

test("due times are kept per entry, read by range with the entry's title, and newest first per entry", () => {
  const cal = store();
  cal.insert(entry("cal_a"));
  cal.insert(entry("cal_b", { atMs: 9_000, cron: null }));
  cal.insert(entry("cal_gone", { deletedAt: 1, deletedBy: "agent" }));
  cal.addTime({ entryId: "cal_a", dueMs: 1_000, outcome: "delivered", deliveredMs: 1_100, recordedAt: 1_100 });
  cal.addTime({ entryId: "cal_a", dueMs: 2_000, outcome: "missed", deliveredMs: null, recordedAt: 3_100 });
  cal.addTime({ entryId: "cal_b", dueMs: 1_500, outcome: "skipped", deliveredMs: null, recordedAt: 1_500 });
  cal.addTime({ entryId: "cal_gone", dueMs: 1_200, outcome: "delivered", deliveredMs: 1_200, recordedAt: 1_200 });
  expect(cal.timesBetween(0, 10_000).map((t) => [t.entryId, t.title, t.dueMs, t.outcome, t.repeating])).toEqual([
    ["cal_a", "Title cal_a", 1_000, "delivered", true],
    ["cal_b", "Title cal_b", 1_500, "skipped", false],
    ["cal_a", "Title cal_a", 2_000, "missed", true]
  ]);
  expect(cal.timesBetween(1_500, 2_000).map((t) => t.dueMs)).toEqual([1_500]);
  expect(cal.recentTimes("cal_a", 1).map((t) => t.dueMs)).toEqual([2_000]);
  expect(cal.hasTime("cal_a", 1_000)).toBe(true);
  expect(cal.hasTime("cal_a", 1_001)).toBe(false);
});
