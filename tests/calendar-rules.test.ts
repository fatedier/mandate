import { expect, test } from "bun:test";
import { CalendarRefusal, checkRepeat, repeatWords } from "../src/server/modules/calendar/calendar-rules.js";
import { ScheduleRefusal } from "../src/server/modules/schedules/cron.js";

function refusal(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (err) {
    return err instanceof CalendarRefusal || err instanceof ScheduleRefusal ? err.message : `other: ${String(err)}`;
  }
}

const at = (iso: string) => Date.parse(iso);

test("a repeat of a common shape is said in words, anything else as its cron", () => {
  expect(repeatWords("30 9 * * 1-5")).toBe("Weekdays 09:30");
  expect(repeatWords("0 9 * * 7")).toBe("Every Sunday 09:00");
  expect(repeatWords("0 9 * * MON")).toBe("Every Monday 09:00");
  expect(repeatWords("0 9 * * 1,3")).toBe("Every Mon, Wed 09:00");
  expect(repeatWords("0 10 1 * *")).toBe("Monthly on the 1st, 10:00");
  expect(repeatWords("0 10 13 * *")).toBe("Monthly on the 13th, 10:00");
  expect(repeatWords("0 17 L * *")).toBe("Last day of the month, 17:00");
  expect(repeatWords("0 10 * * 5#3")).toBe("Third Friday of the month, 10:00");
  expect(repeatWords("0 10 15 */3 *")).toBe("Every 3 months on the 15th, 10:00");
  expect(repeatWords("0 10 15 3,6,9,12 *")).toBe("cron 0 10 15 3,6,9,12 *");
  // A step that does not divide the year comes round unevenly at the year's end.
  expect(repeatWords("0 10 15 */5 *")).toBe("cron 0 10 15 */5 *");
  expect(repeatWords("0 */2 * * *")).toBe("cron 0 */2 * * *");
  expect(repeatWords("  0   8 * * *  ")).toBe("Daily 08:00");
});

test("a repeat that can come due twice within an hour is refused, an hourly one is not", () => {
  const from = at("2026-11-13T07:40:00Z");
  const tight = "A repeat may be due at most once an hour.";
  expect(refusal(() => checkRepeat("*/30 * * * *", "Asia/Singapore", from))).toBe(tight);
  expect(refusal(() => checkRepeat("0,59 9 * * *", "Asia/Singapore", from))).toBe(tight);
  // Looked at between two of an hour's minutes, the hour's last one comes first.
  expect(refusal(() => checkRepeat("0,30 9 * * *", "UTC", at("2026-11-13T09:10:00Z")))).toBe(tight);
  expect(refusal(() => checkRepeat("0 * * * *", "Asia/Singapore", from))).toBeNull();
  // Lord Howe moves its clocks by half an hour: an hourly repeat comes due 30 minutes apart
  // on 3 Oct 2027, more than 2,000 hours ahead but inside the 400 days looked at.
  expect(refusal(() => checkRepeat("0 * * * *", "Australia/Lord_Howe", at("2026-11-13T00:00:00Z")))).toBe(tight);
  expect(refusal(() => checkRepeat("0 10 15 */3 *", "Asia/Singapore", from))).toBeNull();
  expect(refusal(() => checkRepeat("0 9 * *", "Asia/Singapore", from))).toMatch(/^not a 5-field cron expression/);
  expect(refusal(() => checkRepeat("0 9 * * 1", "Mars/Olympus", from))).toMatch(/^not a time zone/);
});
