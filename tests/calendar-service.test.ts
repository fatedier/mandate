import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { CalendarStore } from "../src/server/modules/calendar/calendar-store.js";
import { CalendarService } from "../src/server/modules/calendar/calendar-service.js";
import { CalendarRefusal } from "../src/server/modules/calendar/calendar-rules.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

const ZONE = "Asia/Singapore";
const at = (iso: string) => Date.parse(iso);

/** A clock and timers the test moves on: due callbacks run in time order. */
function fakeTime(start: number) {
  let now = start;
  let seq = 0;
  const waiting = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    timers: {
      now: () => now,
      setTimeout: (run: () => void, ms: number) => { const id = ++seq; waiting.set(id, { at: now + ms, run }); return id; },
      clearTimeout: (id: unknown) => { waiting.delete(id as number); }
    },
    to(ms: number) {
      for (;;) {
        const next = [...waiting.entries()].filter(([, t]) => t.at <= ms).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        waiting.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].run();
      }
      now = ms;
    },
    pending: () => waiting.size
  };
}

function setup(startIso = "2026-11-13T07:40:00Z", db?: StoresEnv) {
  env = db ?? freshStoresEnv("md-calendar-svc-");
  const time = fakeTime(at(startIso));
  const delivered: Array<{ text: string; id: string; inTx: boolean; woke: boolean }> = [];
  const pings: string[][] = [];
  const store = new CalendarStore(env.store.db);
  const calendar = new CalendarService({
    store,
    sse: { emit: (event: string, data: { ids: string[] }) => { if (event === SSE_EVENTS.calendarChanged) pings.push(data.ids); } } as never,
    timeZone: ZONE,
    deliver: (text, id) => {
      const record = { text, id, inTx: env!.store.db.inTransaction, woke: false };
      delivered.push(record);
      return () => { record.woke = true; };
    },
    now: time.now,
    timers: time.timers
  });
  return { calendar, store, time, delivered, pings };
}

function refusal(run: () => unknown): { message: string; status: number } | null {
  try {
    run();
    return null;
  } catch (err) {
    return err instanceof CalendarRefusal ? { message: err.message, status: err.status } : { message: `other: ${String(err)}`, status: 0 };
  }
}

const weekly = { title: "Weekly progress notes", note: "Read last week's tasks and write a short draft.", repeat: "0 9 * * 1" };

test("an entry needs a title, a note, and at or repeat, one of them only, within the limits", () => {
  const { calendar } = setup();
  const words = (input: Parameters<CalendarService["add"]>[0]) => refusal(() => calendar.add(input))?.message;
  expect(words({ title: "", note: "n", at: "1h" })).toBe("An entry needs a title, a note, and at or repeat.");
  expect(words({ title: "t", note: "  ", at: "1h" })).toBe("An entry needs a title, a note, and at or repeat.");
  expect(words({ title: "t", note: "n" })).toBe("An entry needs a title, a note, and at or repeat.");
  expect(words({ title: "t", note: "n", at: "1h", repeat: "0 9 * * 1" })).toBe("Give at or repeat, not both.");
  expect(words({ title: "x".repeat(121), note: "n", at: "1h" })).toBe("A title is at most 120 characters and a note at most 2000.");
  expect(words({ title: "t", note: "x".repeat(2001), at: "1h" })).toBe("A title is at most 120 characters and a note at most 2000.");
  expect(words({ title: "t", note: "n", at: "next week" })).toBe("at must be a relative duration like '30m' or an ISO time with timezone.");
  expect(words({ title: "t", note: "n", at: "30s" })).toBe("at must be from 1 minute to 1 year from now.");
  expect(words({ title: "t", note: "n", at: "400d" })).toBe("at must be from 1 minute to 1 year from now.");
  expect(words({ title: "t", note: "n", repeat: "*/30 * * * *" })).toBe("A repeat may be due at most once an hour.");
  expect(words({ title: "t", note: "n", repeat: "0 9 * *" })).toMatch(/^not a 5-field cron expression/);
  expect(words({ title: "t", note: "n", repeat: "0 9 * * 1", until: "18 Dec" })).toBe("Give days as YYYY-MM-DD.");
  // Fri 13 Nov: the first Monday is the 16th, after an until of the 15th.
  expect(words({ title: "t", note: "n", repeat: "0 9 * * 1", until: "2026-11-15" })).toBe("That repeat is never due by its until day.");
  expect(calendar.entries().length).toBe(0);
});

test("after a gap, each passed time is recorded and only the last deliverable one is delivered, late", () => {
  const { calendar, store, time, delivered } = setup("2026-11-15T00:00:00Z");
  const entry = calendar.add(weekly);
  calendar.update(entry.id, { skip: "2026-11-23" });
  calendar.dispose();
  time.to(at("2026-12-07T03:12:00Z"));
  calendar.start();
  expect(store.recentTimes(entry.id, 10).map((t) => [new Date(t.dueMs).toISOString().slice(0, 10), t.outcome]).reverse()).toEqual([
    ["2026-11-16", "missed"], ["2026-11-23", "skipped"], ["2026-11-30", "missed"], ["2026-12-07", "delivered"]
  ]);
  expect(delivered.map((d) => d.text.split("\n")[0])).toEqual([
    `Calendar: "Weekly progress notes" (every Monday 09:00) was due at 09:00 and comes late, at 11:12; 2 earlier times were missed too.`
  ]);
  expect(calendar.entries()[0]!.next).toBe(at("2026-12-14T01:00:00Z"));
});

test("a paused repeat records its times as paused and wakes no one; resumed, it goes on from the next", () => {
  const { calendar, store, time, delivered } = setup("2026-11-15T00:00:00Z");
  const entry = calendar.add(weekly);
  calendar.pause(entry.id, "user");
  expect(calendar.entries()[0]!.paused?.by).toBe("user");
  expect(calendar.entries()[0]!.next).toBeNull();
  time.to(at("2026-11-23T02:00:00Z"));
  expect(delivered.length).toBe(0);
  expect(store.recentTimes(entry.id, 5).map((t) => t.outcome)).toEqual(["paused", "paused"]);
  calendar.resume(entry.id, "user");
  time.to(at("2026-11-30T01:00:00Z"));
  expect(delivered.length).toBe(1);
  expect(delivered[0]!.text.startsWith(`Calendar: "Weekly progress notes" (every Monday 09:00) is due.`)).toBe(true);
  expect(store.userChangesSince(0).map((c) => c.kind)).toEqual(["resume", "pause"]);
});

test("the agent's update changes what it gives; paused and skip are for a repeat; a skip takes every time that day", () => {
  const { calendar, store } = setup();
  const once = calendar.add({ title: "Once", note: "n", at: "2h" });
  expect(refusal(() => calendar.update(once.id, { paused: true }))?.message).toBe("paused and skip are for a repeat.");
  expect(refusal(() => calendar.update(once.id, { skip: "2026-11-13" }))?.message).toBe("paused and skip are for a repeat.");
  expect(refusal(() => calendar.update("cal_nope", { title: "x" }))).toEqual({ message: "No calendar entry with that id.", status: 404 });
  const twice = calendar.add({ title: "Twice", note: "n", repeat: "0 9,17 * * *" });
  calendar.update(twice.id, { skip: "2026-11-14" });
  expect(store.get(twice.id)!.skips).toEqual([at("2026-11-14T01:00:00Z"), at("2026-11-14T09:00:00Z")]);
  calendar.update(twice.id, { skip: "2026-11-15" });
  expect(store.get(twice.id)!.skips.length).toBe(4);
  const monday = calendar.add(weekly);
  expect(refusal(() => calendar.update(monday.id, { skip: "2026-11-17" }))?.message).toBe("That day is not one of its due days.");
  const changed = calendar.update(monday.id, { title: "Weekly", until: "2026-12-18", timezone: "America/New_York" });
  expect([changed.title, changed.note, changed.repeat?.until, changed.repeat?.timezone]).toEqual(["Weekly", weekly.note, "2026-12-18", "America/New_York"]);
  // A blank until is not given: the end stays.
  expect(calendar.update(monday.id, { until: " " }).repeat?.until).toBe("2026-12-18");
  const moved = calendar.update(once.id, { repeat: "0 8 * * *" });
  expect([moved.once, moved.repeat?.words]).toEqual([null, "Daily 08:00"]);
  expect(calendar.update(once.id, { at: "3h" }).repeat).toBeNull();
});

test("a range lists recorded times and the times still ahead, skipped and paused ones marked", () => {
  const { calendar, time } = setup("2026-11-15T00:00:00Z");
  const a = calendar.add(weekly);
  const b = calendar.add({ title: "Daily", note: "n", repeat: "0 8 * * *" });
  calendar.update(a.id, { skip: "2026-11-23" });
  time.to(at("2026-11-16T03:00:00Z"));
  calendar.pause(b.id, "user");
  const dto = calendar.range(at("2026-11-16T00:00:00Z"), at("2026-11-24T00:00:00Z"));
  const of = (id: string) => dto.times.filter((t) => t.entryId === id).map((t) => [new Date(t.at).toISOString().slice(5, 16), t.outcome]);
  expect(of(a.id)).toEqual([["11-16T01:00", "delivered"], ["11-23T01:00", "skipped"]]);
  expect(of(b.id).slice(0, 3)).toEqual([["11-16T00:00", "delivered"], ["11-17T00:00", "paused"], ["11-18T00:00", "paused"]]);
  expect(dto.entries.map((e) => e.id)).toEqual([a.id, b.id]);
});
