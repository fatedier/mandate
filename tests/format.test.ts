import { expect, test } from "bun:test";
import {
  formatCalendarDate, formatClockTime, formatDateTimeTitle, formatRelativeTime
} from "../src/client/lib/format.js";

test("relative timestamps switch units at a minute, an hour and a day", () => {
  const now = 1_000_000_000_000;
  expect(formatRelativeTime(now - 59_000, now)).toBe("just now");
  expect(formatRelativeTime(now - 60_000, now)).toBe("1m ago");
  expect(formatRelativeTime(now - 59 * 60_000, now)).toBe("59m ago");
  expect(formatRelativeTime(now - 60 * 60_000, now)).toBe("1h ago");
  expect(formatRelativeTime(now - 24 * 60 * 60_000, now)).toBe("1d ago");
});

test("chat timestamps reject missing and invalid values", () => {
  for (const timestamp of [null, "not-a-date"]) {
    expect(formatClockTime(timestamp)).toBe("");
    expect(formatDateTimeTitle(timestamp)).toBe("");
    expect(formatCalendarDate(timestamp)).toBe("");
    expect(formatRelativeTime(timestamp)).toBe("");
  }
});
