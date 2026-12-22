import { expect, test } from "bun:test";
import type { DutyWakeEventDto } from "@shared/api/schedules";
import {
  computeWakeHourlyDensity,
  groupWakesByDay,
  isFrequentInterval,
  scheduleIntervalMinutes,
  wakeBadge,
  wakeMatchesQuery,
  wakeSummaryLine
} from "@/routes/duty/duty-timeline";

const makeWake = (id: number, over: Partial<DutyWakeEventDto> = {}): DutyWakeEventDto => ({
  id,
  scheduleId: `sch_${id}`,
  scheduleName: "hourly patrol",
  threadId: `thr_${id}`,
  threadTitle: "Proxy patrol",
  startedAt: "2026-12-16T09:05:00.000Z",
  finishedAt: "2026-12-16T09:05:03.000Z",
  outcome: "woke",
  durationMs: 3000,
  line: "upstream 502 spike\nsecond line",
  missed: 0,
  reportOutcome: "sent",
  ...over
});

test("scheduleIntervalMinutes derives a stable clock-independent cadence across windowed and non-dividing crons", () => {
  const tz = "Asia/Shanghai";
  const every2 = scheduleIntervalMinutes({ cron: "*/2 * * * *", timezone: tz });
  expect(every2).toBe(2);
  expect(isFrequentInterval(every2)).toBe(true);

  const windowed5 = scheduleIntervalMinutes({ cron: "3-58/5 9-22 * * 1-5", timezone: tz });
  expect(windowed5).toBe(5);
  expect(isFrequentInterval(windowed5)).toBe(true);

  // */25 fires at :00, :25, :50 (10m hour-boundary wrap); must stay 25m, never flip to 10m.
  const every25 = scheduleIntervalMinutes({ cron: "*/25 * * * *", timezone: tz });
  expect(every25).toBe(25);
  expect(isFrequentInterval(every25)).toBe(false);

  const list25 = scheduleIntervalMinutes({ cron: "0,25,50 * * * *", timezone: tz });
  expect(list25).toBe(25);
  expect(isFrequentInterval(list25)).toBe(false);

  const hourly = scheduleIntervalMinutes({ cron: "5 6-23 * * *", timezone: tz });
  expect(hourly).toBe(60);
  expect(isFrequentInterval(hourly)).toBe(false);

  expect(scheduleIntervalMinutes({ cron: "invalid cron", timezone: tz })).toBeNull();
});

test("computeWakeHourlyDensity buckets the full rolling 24h chronologically ending at the current hour", () => {
  const nowMs = new Date(2026, 11, 16, 17, 30, 0).getTime();
  const at = (dayOffset: number, hour: number, min = 5) => new Date(2026, 11, 16 + dayOffset, hour, min, 0).toISOString();
  const events = [
    makeWake(1, { startedAt: at(0, 15, 5), threadTitle: "Proxy patrol", outcome: "woke" }),
    makeWake(2, { startedAt: at(0, 15, 20), threadTitle: "Ticket watch", outcome: "failed", reportOutcome: null }),
    makeWake(3, { startedAt: at(-1, 20, 0), threadTitle: "Nightly sync", outcome: "manual_woke" }),
    // Inside the rolling 24h window (23h45m ago): lands in the leading partial yesterday slot, never colliding with today's 17:00.
    makeWake(4, { startedAt: at(-1, 17, 45), threadTitle: "Boundary wake", outcome: "woke" }),
    // Strictly older than 24h (24h15m ago): excluded.
    makeWake(5, { startedAt: at(-1, 17, 15), threadTitle: "Expired wake", outcome: "woke" })
  ];
  const density = computeWakeHourlyDensity(events, nowMs);
  const byHour = (list: typeof density, hour: number, isYesterday?: boolean) =>
    list.find((b) => b.hour === hour && (isYesterday === undefined || b.isYesterday === isYesterday))!;

  expect(density).toHaveLength(25);
  // Oldest on the left (Yesterday 17:30–18:00), current hour on the far right (Today 17:00).
  expect(density[0]!.hour).toBe(17);
  expect(density[0]!.isYesterday).toBe(true);
  expect(density[0]!.label).toBe("Yesterday 17:30–18:00");
  expect(density[24]!.hour).toBe(17);
  expect(density[24]!.isYesterday).toBe(false);
  expect(density[24]!.label).toBe("17:00");
  expect(density.map((b) => b.hour)).toEqual([
    17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17
  ]);

  expect(byHour(density, 15).count).toBe(2);
  expect(byHour(density, 15).failedCount).toBe(1);
  expect([...byHour(density, 15).eventIds]).toEqual([1, 2]);
  expect(byHour(density, 15).titles).toEqual(["Proxy patrol", "Ticket watch"]);
  expect(byHour(density, 20).count).toBe(1);
  expect(byHour(density, 20).isYesterday).toBe(true);
  expect(byHour(density, 20).label).toBe("Yesterday 20:00");
  expect(byHour(density, 17, true).count).toBe(1);
  expect([...byHour(density, 17, true).eventIds]).toEqual([4]);
  expect(byHour(density, 17, false).count).toBe(0);
  expect(density.every((b) => b.coverage === "complete")).toBe(true);

  // When server coverage starts at 15:10 today, hours before 15:00 are uncovered,
  // 15:00 is partial, and 16:00 + current hour 17:00 are complete.
  const truncated = computeWakeHourlyDensity(events, nowMs, {
    complete24h: false,
    coveredSince: at(0, 15, 10)
  });
  expect(byHour(truncated, 14).coverage).toBe("uncovered");
  expect(byHour(truncated, 20).coverage).toBe("uncovered");
  expect(byHour(truncated, 17, true).coverage).toBe("uncovered");
  expect(byHour(truncated, 15).coverage).toBe("partial");
  expect(byHour(truncated, 16).coverage).toBe("complete");
  expect(byHour(truncated, 17, false).coverage).toBe("complete");

  // Truncation inside the leading partial edge (Yesterday 17:45) marks only slot 0 partial.
  const edgeTruncated = computeWakeHourlyDensity(events, nowMs, {
    complete24h: false,
    coveredSince: at(-1, 17, 45)
  });
  expect(edgeTruncated[0]!.coverage).toBe("partial");
  expect(edgeTruncated.slice(1).every((b) => b.coverage === "complete")).toBe(true);
});

test("computeWakeHourlyDensity handles hour rollover within clock skew without clamping into the prior hour", () => {
  const nowMs = new Date(2026, 11, 16, 17, 59, 55).getTime();
  const events = [
    makeWake(1, { startedAt: new Date(2026, 11, 16, 17, 40, 0).toISOString() }),
    // Arrived via SSE 7s after `useNow()` across the 18:00 boundary (within 60s tolerance).
    makeWake(2, { startedAt: new Date(2026, 11, 16, 18, 0, 2).toISOString() }),
    // Far-future timestamp beyond tolerance must be ignored.
    makeWake(3, { startedAt: new Date(2026, 11, 16, 19, 0, 0).toISOString() })
  ];
  const density = computeWakeHourlyDensity(events, nowMs);
  expect(density[24]!.hour).toBe(18);
  expect([...density[24]!.eventIds]).toEqual([2]);
  expect(density[23]!.hour).toBe(17);
  expect([...density[23]!.eventIds]).toEqual([1]);
  expect(density.flatMap((b) => [...b.eventIds])).toEqual([1, 2]);
});

test("computeWakeHourlyDensity keeps repeated DST fall-back hours separate with distinct offset labels", () => {
  const prevTz = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    // Nov 1, 2026 in America/New_York: 01:00 occurs twice (05:00Z EDT / UTC-4, then 06:00Z EST / UTC-5).
    const secondOneThirtyMs = Date.parse("2026-11-01T06:30:00.000Z");
    const events = [
      makeWake(10, { startedAt: "2026-11-01T05:15:00.000Z", threadTitle: "First 01:00" }),
      makeWake(11, { startedAt: "2026-11-01T06:15:00.000Z", threadTitle: "Second 01:00" })
    ];
    const density = computeWakeHourlyDensity(events, secondOneThirtyMs);
    expect(density).toHaveLength(25);
    const firstOneAm = density[23]!;
    const secondOneAm = density[24]!;
    expect(firstOneAm.hour).toBe(1);
    expect(secondOneAm.hour).toBe(1);
    expect(firstOneAm.startMs).toBe(Date.parse("2026-11-01T05:00:00.000Z"));
    expect(secondOneAm.startMs).toBe(Date.parse("2026-11-01T06:00:00.000Z"));
    expect([...firstOneAm.eventIds]).toEqual([10]);
    expect([...secondOneAm.eventIds]).toEqual([11]);
    expect(firstOneAm.label).toBe("01:00 (UTC-4)");
    expect(secondOneAm.label).toBe("01:00 (UTC-5)");

    // Mar 9, 2026 00:00 EDT (24h after Mar 8 spring-forward) reaches back to Mar 7 23:00 EST,
    // which must use a calendar date prefix rather than duplicating "Yesterday 23:00".
    const afterSpringMidnightMs = Date.parse("2026-03-09T04:00:00.000Z");
    const afterSpring = computeWakeHourlyDensity([], afterSpringMidnightMs);
    expect(afterSpring[0]!.label).toBe("Mar 7 23:00");
    expect(afterSpring[afterSpring.length - 2]!.label).toBe("Yesterday 23:00");

    // Nov 2, 2026 00:30 EST starts its 24h window inside Nov 1's DST transition hour
    // (01:30 EDT -> 01:00 EST), so both endpoints carry their respective UTC offsets.
    const afterFallbackHalfHourMs = Date.parse("2026-11-02T05:30:00.000Z");
    const afterFallback = computeWakeHourlyDensity([], afterFallbackHalfHourMs);
    expect(afterFallback[0]!.label).toBe("Yesterday 01:30 (UTC-4)–01:00 (UTC-5)");
    expect(afterFallback[1]!.label).toBe("Yesterday 01:00 (UTC-5)");
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});

test("computeWakeHourlyDensity aligns sub-hour DST transitions cleanly in Australia/Lord_Howe", () => {
  const prevTz = process.env.TZ;
  process.env.TZ = "Australia/Lord_Howe";
  try {
    // Fall-back on Apr 5, 2026: 02:00 UTC+11 (Apr 4 15:00Z) -> 01:30 UTC+10:30 (30-minute shift).
    // Both occurrences of 01:45 must land in separate local-hour buckets.
    const fallbackNowMs = Date.parse("2026-04-04T16:00:00.000Z"); // Apr 5 02:30 UTC+10:30
    const fallbackEvents = [
      makeWake(20, { startedAt: "2026-04-04T14:45:00.000Z", threadTitle: "First 01:45" }),
      makeWake(21, { startedAt: "2026-04-04T15:15:00.000Z", threadTitle: "Second 01:45" })
    ];
    const fallbackDensity = computeWakeHourlyDensity(fallbackEvents, fallbackNowMs);
    const firstSlot = fallbackDensity.find((b) => b.eventIds.has(20))!;
    const secondSlot = fallbackDensity.find((b) => b.eventIds.has(21))!;
    expect(firstSlot.startMs).not.toBe(secondSlot.startMs);
    expect(firstSlot.label).toBe("01:00");
    expect(secondSlot.label).toBe("01:30");

    // Spring-forward on Oct 4, 2026: 02:00 UTC+10:30 (Oct 3 15:30Z) -> 02:30 UTC+11 (30-minute shift).
    // 02:45 UTC+11 must land in an 02:30 (hour 2) bucket, not 01:30.
    const springNowMs = Date.parse("2026-10-03T16:30:00.000Z"); // Oct 4 03:30 UTC+11
    const springEvents = [
      makeWake(22, { startedAt: "2026-10-03T15:45:00.000Z", threadTitle: "Spring 02:45" })
    ];
    const springDensity = computeWakeHourlyDensity(springEvents, springNowMs);
    const springSlot = springDensity.find((b) => b.eventIds.has(22))!;
    expect(springSlot.hour).toBe(2);
    expect(springSlot.label).toBe("02:30");
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});

test("groupWakesByDay labels Today, Yesterday, and weekday groups newest-first", () => {
  const nowMs = new Date(2026, 11, 16, 17, 30, 0).getTime();
  const events = [
    makeWake(1, { startedAt: new Date(2026, 11, 16, 16, 0, 0).toISOString() }),
    makeWake(2, { startedAt: new Date(2026, 11, 15, 11, 0, 0).toISOString() }),
    makeWake(3, { startedAt: new Date(2026, 11, 13, 9, 0, 0).toISOString() })
  ];
  const groups = groupWakesByDay(events, nowMs);
  expect(groups.map((g) => g.label)).toEqual(["Today · Dec 16", "Yesterday · Dec 15", "Sun · Dec 13"]);
  expect(groups.map((g) => g.items.map((i) => i.id))).toEqual([[1], [2], [3]]);
});

test("wakeBadge, wakeSummaryLine, and wakeMatchesQuery classify and search wake events", () => {
  expect(wakeBadge({ outcome: "failed", reportOutcome: "sent" })).toEqual({ label: "Failed", tone: "failed" });
  expect(wakeBadge({ outcome: "woke", reportOutcome: "sent" })).toEqual({ label: "Reported", tone: "reported" });
  expect(wakeBadge({ outcome: "woke", reportOutcome: "told_by_wait" })).toEqual({ label: "Reported", tone: "reported" });
  expect(wakeBadge({ outcome: "woke", reportOutcome: "no_report" })).toEqual({ label: "No report", tone: "no_report" });
  expect(wakeBadge({ outcome: "woke", reportOutcome: "owner_note" })).toEqual({ label: "Noted", tone: "noted" });
  expect(wakeBadge({ outcome: "woke", reportOutcome: null })).toEqual({ label: "Woke", tone: "woke" });

  expect(wakeSummaryLine("\n  upstream 502 spike  \nsecond line")).toBe("upstream 502 spike");
  expect(wakeSummaryLine("   \n\t")).toBe("");

  const ev = makeWake(1, { outcome: "manual_woke", reportOutcome: "no_report" });
  expect(wakeMatchesQuery(ev, "proxy 502")).toBe(true);
  expect(wakeMatchesQuery(ev, "manual no report")).toBe(true);
  expect(wakeMatchesQuery(ev, "proxy missing-token")).toBe(false);
});
