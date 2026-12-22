import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { toolContext } from "./helpers/typed.js";
import { CalendarService } from "../src/server/modules/calendar/calendar-service.js";
import { CalendarStore } from "../src/server/modules/calendar/calendar-store.js";
import { buildCalendarTools } from "../src/server/modules/calendar/tools/calendar-tools.js";
import { renderCalendarSection } from "../src/server/modules/calendar/calendar-text.js";

let env: (StoresEnv & { calendar: CalendarService }) | null = null;
afterEach(() => { env?.calendar.dispose(); env?.cleanup(); env = null; });

const ZONE = "Asia/Singapore";
const at = (iso: string) => Date.parse(iso);

function setup(startIso = "2026-11-13T07:40:00Z") {
  const stores = freshStoresEnv("md-calendar-tool-");
  let now = at(startIso);
  const store = new CalendarStore(stores.store.db);
  const delivered: string[] = [];
  const calendar = new CalendarService({ store, sse: { emit: () => {} } as never, timeZone: ZONE, deliver: (text) => { delivered.push(text); return () => {}; }, now: () => now });
  env = Object.assign(stores, { calendar });
  const tool = buildCalendarTools({ calendar, timeZone: ZONE, now: () => now })[0]!;
  const call = async (args: Record<string, unknown>) => tool.handler(args as never, toolContext({ threadId: "thr_personal", wakeId: "w1" }));
  return { tool, call, calendar, store, delivered, setNow: (iso: string) => { now = at(iso); calendar.settle(); } };
}

const idIn = (out: unknown): string => /`(cal_[A-Za-z0-9_-]{11})`/.exec(String(out))?.[1] ?? "";

// A blank until is a field a model fills without meaning it, as every other
// blank: the end stays. An end goes by adding the entry again.
test("update changes what it gives; skip takes the day; a blank until keeps the end; paused pauses", async () => {
  const { call, calendar, store } = setup();
  const id = idIn(await call({ action: "add", title: "Twice", note: "n", repeat: "0 9,17 * * *", until: "2026-12-18" }));
  await call({ action: "update", id, skip: "2026-11-14" });
  expect(store.get(id)!.skips).toEqual([at("2026-11-14T01:00:00Z"), at("2026-11-14T09:00:00Z")]);
  expect(String(await call({ action: "update", id, title: "Twice a day", until: "" }))).toContain("until 18 Dec");
  expect(store.get(id)!.untilDay).toBe("2026-12-18");
  expect(String(await call({ action: "update", id, until: "2026-12-24" }))).toContain("until 24 Dec");
  const paused = String(await call({ action: "update", id, paused: true }));
  expect(paused.endsWith(" · paused")).toBe(true);
  expect(calendar.entries()[0]!.paused?.by).toBe("agent");
  expect(await call({ action: "update", id, skip: "14 Nov" })).toEqual({ error: "Give days as YYYY-MM-DD." });
  expect(await call({ action: "remove", id })).toBe(`Removed "Twice a day".`);
  expect(calendar.entries().length).toBe(0);
});

test("read of one entry gives it whole and its last times, a delivered one with how many earlier times it stood for", async () => {
  const { call, setNow } = setup("2026-11-15T00:00:00Z");
  const id = idIn(await call({ action: "add", title: "Weekly", note: "Read last week's tasks.\nWrite a short draft.", repeat: "0 9 * * 1", until: "2026-12-18" }));
  await call({ action: "update", id, skip: "2026-11-30" });
  setNow("2026-11-23T03:00:00Z");
  const out = String(await call({ action: "read", id }));
  expect(out).toContain(`\`${id}\` "Weekly"`);
  expect(out).toContain("every Monday 09:00 until 18 Dec (cron 0 9 * * 1, Asia/Singapore)");
  expect(out).toContain("Skipped: Mon 30 Nov 09:00");
  expect(out).toContain("Note:\nRead last week's tasks.\nWrite a short draft.");
  // Mandate off over the 16th: the 23rd's delivery stood for it too.
  expect(out).toContain("- Mon 23 Nov 09:00 delivered 11:00; 1 earlier time was missed too\n- Mon 16 Nov 09:00 missed");
});

test("read of days lists each day's times, with what became of the past ones, from today for a week by default", async () => {
  const { call, setNow } = setup("2026-11-15T00:00:00Z");
  const weekly = idIn(await call({ action: "add", title: "Weekly", note: "n", repeat: "0 9 * * 1" }));
  const daily = idIn(await call({ action: "add", title: "Daily", note: "n", repeat: "0 8 * * *" }));
  // Each due time reached as it comes, as the timer would.
  for (const iso of ["2026-11-16T00:00:00Z", "2026-11-16T01:00:00Z", "2026-11-16T03:00:00Z"]) setNow(iso);
  await call({ action: "update", id: daily, paused: true });
  const out = String(await call({ action: "read", from: "2026-11-16", to: "2026-11-17" }));
  expect(out).toBe([
    "Mon 16 Nov",
    `- 08:00 \`${daily}\` "Daily" · delivered 08:00`,
    `- 09:00 \`${weekly}\` "Weekly" · delivered 09:00`,
    "Tue 17 Nov",
    `- 08:00 \`${daily}\` "Daily" · paused`
  ].join("\n"));
  const week = String(await call({ action: "read" }));
  expect(week.startsWith("Mon 16 Nov")).toBe(true);
  expect(week).toContain("Mon 23 Nov");
  expect(week).not.toContain("Tue 24 Nov");
  expect(await call({ action: "read", from: "2026-11-17", to: "2026-11-16" })).toEqual({ error: "to must be on or after from, and at most 92 days after it." });
  expect(await call({ action: "read", from: "2026-11-01", to: "2027-02-02" })).toEqual({ error: "to must be on or after from, and at most 92 days after it." });
});

test("the runtime context lists the live entries and the user's changes lately", () => {
  const { calendar } = setup("2026-11-13T07:40:00Z");
  const clock = { timeZone: ZONE, now: at("2026-11-13T07:40:00Z") };
  expect(renderCalendarSection([], [], clock)).toBe("None.");
  const weekly = calendar.add({ title: "Weekly", note: "n", repeat: "0 9 * * 1" });
  const once = calendar.add({ title: "Handover", note: "n", at: "2026-11-17T10:00:00+08:00" });
  const paused = calendar.add({ title: "Nightly", note: "n", repeat: "30 9 * * 1-5", until: "2026-12-18" });
  const away = calendar.add({ title: "NY", note: "n", repeat: "0 9 * * 1", timezone: "America/New_York" });
  const gone = calendar.add({ title: "Old", note: "n", repeat: "0 10 * * *" });
  calendar.pause(paused.id, "user");
  calendar.remove(gone.id, "user");
  const section = renderCalendarSection(calendar.entries(), calendar.userChangesSince(clock.now - 3 * 86_400_000), clock);
  expect(section).toBe([
    `- \`${weekly.id}\` "Weekly" · every Monday 09:00 · next Mon 16 Nov 09:00`,
    `- \`${once.id}\` "Handover" · once Tue 17 Nov 10:00`,
    `- \`${paused.id}\` "Nightly" · weekdays 09:30 until 18 Dec · paused by the user`,
    `- \`${away.id}\` "NY" · every Monday 09:00 (America/New_York) · next Mon 16 Nov 22:00`,
    `Changed by the user lately: deleted "Old" (13 Nov 15:40); paused "Nightly" (13 Nov 15:40)`
  ].join("\n"));
});
