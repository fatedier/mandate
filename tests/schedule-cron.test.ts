import { expect, test } from "bun:test";
import { describeCron, nextDue, ScheduleRefusal } from "../src/server/modules/schedules/cron.js";

test("the next due time follows the cron in its time zone", () => {
  expect(nextDue("0 9 * * *", "Asia/Singapore", new Date("2026-11-04T08:20:00.000Z")).toISOString()).toBe("2026-11-05T01:00:00.000Z");
  expect(nextDue("*/15 * * * *", "UTC", new Date("2026-11-04T08:20:00.000Z")).toISOString()).toBe("2026-11-04T08:30:00.000Z");
});

test("a time the clocks skip runs at the next real time, then the cron resumes", () => {
  // 02:30 does not exist in New York on 2026-03-08: croner runs it at 03:30 EDT.
  const first = nextDue("30 2 * * *", "America/New_York", new Date("2026-03-07T12:00:00.000Z"));
  expect(first.toISOString()).toBe("2026-03-08T07:30:00.000Z");
  expect(nextDue("30 2 * * *", "America/New_York", first).toISOString()).toBe("2026-03-09T06:30:00.000Z");
});

test("the hour the clocks repeat never yields a time already past", () => {
  // 01:30 comes twice in New York on 2026-11-01; at 01:15 EST croner's own
  // answer is the first 01:30 (EDT), 45 minutes back.
  const after = new Date("2026-11-01T06:15:00.000Z");
  const next = nextDue("30 1 * * *", "America/New_York", after);
  expect(next.getTime()).toBeGreaterThan(after.getTime());
  expect(next.toISOString()).toBe("2026-11-02T06:30:00.000Z");
  const quarter = nextDue("*/15 * * * *", "America/New_York", after);
  expect(quarter.getTime()).toBeGreaterThan(after.getTime());
});

test("a bad cron or zone is refused with what is wrong", () => {
  expect(() => nextDue("61 9 * * *", "UTC", new Date())).toThrow(ScheduleRefusal);
  expect(() => nextDue("0 0 9 * * *", "UTC", new Date())).toThrow(/5/);
  expect(() => nextDue("0 9 * * *", "Nope/Zone", new Date())).toThrow(ScheduleRefusal);
});

test("common crons read in words, the rest as they are", () => {
  expect(describeCron("0 9 * * *")).toBe("Daily 09:00");
  expect(describeCron("30 18 * * *")).toBe("Daily 18:30");
  expect(describeCron("0 9 * * 1-5")).toBe("Weekdays 09:00");
  expect(describeCron("0 9 * * MON-FRI")).toBe("Weekdays 09:00");
  expect(describeCron("0 * * * *")).toBe("Hourly");
  expect(describeCron("5 * * * *")).toBe("Hourly at :05");
  expect(describeCron("0 */3 * * *")).toBe("Every 3h");
  expect(describeCron("5 */3 * * *")).toBe("Every 3h, 00:05–21:05");
  expect(describeCron("*/15 * * * *")).toBe("Every 15 min");
  expect(describeCron("0 9 * * 1")).toBe("Mon 09:00");
  expect(describeCron("30 14 * * 0")).toBe("Sun 14:30");
  expect(describeCron("0 8 * * 7")).toBe("Sun 08:00");
  expect(describeCron("15 10 * * FRI")).toBe("Fri 10:15");
  expect(describeCron("5 9-21/3 * * *")).toBe("Every 3h, 09:05–21:05");
  expect(describeCron("15 9-21/3 * * *")).toBe("Every 3h, 09:15–21:15");
  expect(describeCron("5 9-20/3 * * *")).toBe("Every 3h, 09:05–18:05");
  expect(describeCron("0 9-17 * * *")).toBe("Hourly, 09:00–17:00");
  expect(describeCron("5 9-21/3 * * 1-5")).toBe("Weekdays, every 3h, 09:05–21:05");
  expect(describeCron("*/10 9-21 * * *")).toBe("Every 10 min, 09:00–21:50");
  expect(describeCron("*/15 8-18 * * *")).toBe("Every 15 min, 08:00–18:45");
  expect(describeCron("*/10 9 * * *")).toBe("Every 10 min, 09:00–09:50");
  expect(describeCron("*/30 9-17 * * 1-5")).toBe("Weekdays, every 30 min, 09:00–17:30");
  expect(describeCron("0 9 1 * *")).toBe("cron 0 9 1 * *");
  expect(describeCron("61 9 * * *")).toBe("cron 61 9 * * *");
  expect(describeCron("0 24 * * *")).toBe("cron 0 24 * * *");
  expect(describeCron("*/0 9-21 * * *")).toBe("cron */0 9-21 * * *");
  expect(describeCron("5 21-9/3 * * *")).toBe("cron 5 21-9/3 * * *");
  expect(describeCron("0 9 * * 8")).toBe("cron 0 9 * * 8");
  expect(describeCron(" 0  9 * * * ")).toBe("Daily 09:00");
});
