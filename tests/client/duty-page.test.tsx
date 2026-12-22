import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { toast } from "sonner";
import { DutyPage } from "@/routes/duty/DutyPage";
import { OnDutyNavRow } from "@/shell/OnDutyNavRow";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useThreadStatusStore } from "@/store/thread-status";
import { useComposerMentionRequests } from "@/routes/window/chat/composer-mention-request";
import { API_PATHS, SSE_EVENTS } from "@shared/api-contracts";
import { attachSnapshotSseListeners } from "@/lib/snapshot-sse-listeners";
import { formatDue } from "@/lib/duty";
import type { ManagerThreadDto } from "@shared/api/agents";
import type { DutyWakeEventDto, ScheduleDto } from "@shared/api/schedules";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, settle } from "../helpers/mount.js";
import { dutySummaryDto, managerThreadDto, scheduleDto } from "../helpers/client-builders.js";

// The On duty page: every duty thread in the order it was made, its checks,
// and what the user may do from here.

afterEach(() => {
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false });
    usePersonalAgentStore.setState({ agent: null });
    useThreadStatusStore.getState().replace({ threads: [], waiting: [] });
    useComposerMentionRequests.setState({ byDraft: {}, available: {} });
  });
});

const soon = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const dutyThread = (id: string, title: string, createdAt: string, schedules: Partial<ScheduleDto>[], over: Partial<ManagerThreadDto> = {}, level: "investigate" | "fix_for_review" = "investigate") =>
  managerThreadDto(id, { title, createdAt, duty: dutySummaryDto({ level, schedules: schedules.map((s, i) => scheduleDto(`${id}_s${i}`, { threadId: id, nextDueAt: soon(2), ...s })) }), ...over });

function seed(threads: ManagerThreadDto[]) {
  act(() => {
    useManagerThreadsStore.getState().replaceAll(threads);
    usePersonalAgentStore.setState({ agent: { threadId: "thr_g", name: "Juno", named: true, unread: false, voiceConfigured: false, lastVisibleSeq: 0, questions: [] } as never });
  });
}

const three = () => [
  dutyThread("thr_c", "Seed stock watch", "2026-11-03T00:00:00.000Z", [{ name: "seed stock", cronText: "Every 2 h", briefLine: "Seed packets running low", lastOutcome: "quiet", status: "paused" }]),
  dutyThread("thr_a", "Greenhouse sensor watch", "2026-11-01T00:00:00.000Z", [{ name: "sensors", cronText: "Every 30 min", briefLine: "Odd readings from the bed sensors", lastOutcome: "quiet" }]),
  dutyThread("thr_b", "Compost bin", "2026-11-02T00:00:00.000Z", [{ name: "compost", cronText: "Hourly", briefLine: "Fill level of the compost bin", lastOutcome: "failed", consecutiveFailures: 3 }], {}, "fix_for_review")
];

function render(calls: Array<{ method: string; url: string }> = [], answer: (url: string, method: string) => Response = () => jsonResponse({ runs: [] })) {
  mockFetch((call) => { calls.push({ method: call.method, url: call.url }); return answer(call.url, call.method); });
  return mount(
    <MemoryRouter initialEntries={["/duty"]}>
      <Routes>
        <Route path="/duty" element={<><OnDutyNavRow current /><DutyPage /></>} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>
  ).host;
}

const rows = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[data-slot="duty-row"]')];
const rowOf = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-slot="duty-row"][data-thread-id="${id}"]`)!;
/** A button by its name: its words, or its label when it is an icon. */
const button = (el: HTMLElement, name: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name || b.getAttribute("aria-label") === name);
const chip = (host: HTMLElement, text: string) => [...host.querySelectorAll<HTMLButtonElement>('[data-slot="duty-chip"]')].find((b) => b.textContent === text)!;
const chips = (host: HTMLElement) => [...host.querySelectorAll('[data-slot="duty-chip"]')].map((c) => c.textContent);
/** Opens a row's ⋯ and gives its items' words. */
async function menuOf(row: HTMLElement): Promise<HTMLElement[]> {
  await act(async () => {
    button(row, "More actions")!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}
function toasts(): string[] {
  const shown: string[] = [];
  const original = toast.error;
  toast.error = ((message: unknown) => { shown.push(String(message)); return ""; }) as typeof toast.error;
  onCleanup(() => { toast.error = original; });
  return shown;
}

test("the filters count and filter: all, failing, paused; and the next check", () => {
  seed(three());
  const host = render();
  expect(chips(host)).toEqual(["All 3", "Failing 1", "Paused 1"]);
  // The soonest due time, in the reader's clock (its date too when it is tomorrow).
  const next = [...useManagerThreadsStore.getState().threads.values()].flatMap((t) => t.duty?.schedules ?? [])
    .filter((x) => x.status === "active" && x.nextDueAt).map((x) => x.nextDueAt!).sort()[0]!;
  expect(host.querySelector('[data-slot="duty-next"]')?.textContent).toBe(`Next check ${formatDue(next, Date.now())}`);
  act(() => { chip(host, "Failing 1").click(); });
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_b"]);
  act(() => { chip(host, "Paused 1").click(); });
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_c"]);
  act(() => { chip(host, "All 3").click(); });
  expect(rows(host)).toHaveLength(3);
});

test("pressing a row (not its title) shows its schedules, their last checks and its level", async () => {
  seed(three());
  const calls: Array<{ method: string; url: string }> = [];
  const host = render(calls, (url) => url.endsWith("/runs")
    ? jsonResponse({ runs: [{ dueAt: soon(-1), startedAt: soon(-1), outcome: "failed", line: "the bin sensor did not answer", missed: 0, durationMs: 40 }] })
    : jsonResponse({}));
  act(() => { rowOf(host, "thr_b").click(); });
  await settle(10);
  const runs = host.querySelector<HTMLElement>('[data-slot="duty-runs"]')!;
  expect(runs.textContent).toContain("the bin sensor did not answer");
  expect(runs.textContent).toContain("Fix for review");
  expect(calls.some((c) => c.url.endsWith(API_PATHS.scheduleRuns("thr_b_s0")))).toBe(true);
  // Pressing the title opens the thread, not the checks.
  act(() => { rowOf(host, "thr_a").querySelector<HTMLButtonElement>('button[data-slot="duty-title"]')!.click(); });
  await settle(5);
  expect(host.querySelectorAll('[data-slot="duty-runs"]')).toHaveLength(0);
});

test("Run now, Pause and Resume call their routes; a refusal toasts its fixed words", async () => {
  seed(three());
  const shown = toasts();
  const calls: Array<{ method: string; url: string }> = [];
  let refusal: { code: string; status: number } | null = null;
  const host = render(calls, () => (refusal ? jsonResponse({ error: "x", code: refusal.code }, refusal.status) : jsonResponse({ schedule: {} })));
  const press = async (id: string, name: string) => { await act(async () => { button(rowOf(host, id), name)!.click(); }); await settle(5); };
  await press("thr_a", "Run now");
  await press("thr_a", "Pause");
  await press("thr_c", "Resume");
  expect(calls.filter((c) => c.method === "POST").map((c) => c.url.replace(/^.*\/api/, "/api"))).toStrictEqual([
    API_PATHS.scheduleRun("thr_a_s0"), API_PATHS.schedulePause("thr_a_s0"), API_PATHS.scheduleResume("thr_c_s0")
  ]);
  for (const [code, status, id, name] of [["running", 409, "thr_a", "Run now"], ["paused", 409, "thr_a", "Run now"], ["archived", 409, "thr_c", "Resume"], ["missing", 404, "thr_a", "Pause"]] as const) {
    refusal = { code, status };
    await press(id, name);
  }
  expect(shown).toStrictEqual([
    "Could not run the check: one is running now.",
    "Could not run the check: it is paused.",
    "Could not resume it: its thread is archived.",
    "Could not pause it: x"
  ]);
});

test("a thread with several schedules acts per schedule", async () => {
  seed([dutyThread("thr_m", "greenhouse checks", "2026-11-01T00:00:00.000Z", [{ name: "moisture" }, { name: "light" }])]);
  const calls: Array<{ method: string; url: string }> = [];
  const host = render(calls);
  const row = rowOf(host, "thr_m");
  expect(row.textContent).toContain("2 schedules");
  expect(button(row, "Run now") === undefined).toBe(true);
  expect((await menuOf(row)).map((i) => i.textContent)).toEqual(["Show in sidebar", "Mention", "Open"]);
  act(() => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  act(() => { row.click(); });
  await settle(10);
  const runs = host.querySelector<HTMLElement>('[data-slot="duty-runs"]')!;
  expect([...runs.querySelectorAll("button")].filter((b) => b.getAttribute("aria-label") === "Run now")).toHaveLength(2);
});

test("Show in sidebar and Remove from sidebar", async () => {
  const t = dutyThread("thr_a", "Greenhouse sensor watch", "2026-11-01T00:00:00.000Z", [{}]);
  const there = dutyThread("thr_b", "Compost bin", "2026-11-02T00:00:00.000Z", [{}]);
  seed([t, { ...there, duty: { ...there.duty!, sidebarAddedAt: "2026-11-05T00:00:00.000Z" } }]);
  const calls: Array<{ method: string; url: string }> = [];
  const host = render(calls, () => jsonResponse({ ok: true }));
  await act(async () => { (await menuOf(rowOf(host, "thr_a"))).find((i) => i.textContent === "Show in sidebar")!.click(); });
  await act(async () => { (await menuOf(rowOf(host, "thr_b"))).find((i) => i.textContent === "Remove from sidebar")!.click(); });
  await settle(5);
  expect(calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url.replace(/^.*\/api/, "/api")}`)).toStrictEqual([
    `PUT ${API_PATHS.dutySidebar("thr_a")}`, `DELETE ${API_PATHS.dutySidebar("thr_b")}`
  ]);
});

test("on a phone the same rows, with ⋯ always there and Run now and Pause in it; pressing a row shows its checks", async () => {
  onCleanup(fakePhoneWidth());
  seed(three());
  const calls: Array<{ method: string; url: string }> = [];
  const host = render(calls, () => jsonResponse({ schedule: {}, runs: [] }));
  const card = rowOf(host, "thr_a");
  expect(button(card, "Run now") === undefined).toBe(true);
  const items = await menuOf(card);
  expect(items.map((i) => i.textContent)).toEqual(["Checks", "Run now", "Pause", "Show in sidebar", "Mention", "Open"]);
  await act(async () => { items[1]!.click(); });
  await settle(5);
  expect(calls.some((c) => c.method === "POST" && c.url.endsWith(API_PATHS.scheduleRun("thr_a_s0")))).toBe(true);
  act(() => { card.click(); });
  await settle(10);
  expect(host.querySelector('[data-slot="duty-runs"]')).not.toBeNull();
  // From the keyboard too: Checks in ⋯ closes and opens them.
  const checks = (await menuOf(card)).find((i) => i.textContent === "Checks")!;
  expect(checks.dataset.open).toBe("true");
  await act(async () => { checks.click(); });
  await settle(5);
  expect(host.querySelector('[data-slot="duty-runs"]') === null).toBe(true);
});

test("with schedules off the page says so, no next check is shown, and nothing can be run, paused or resumed", async () => {
  // Off the hour, so the next check's time cannot read as the row's "Daily 09:00" in any zone.
  setSystemTime(new Date("2026-11-26T12:17:00.000Z"));
  onCleanup(() => setSystemTime());
  const t = dutyThread("thr_a", "Greenhouse sensor watch", "2026-11-01T00:00:00.000Z", [{}]);
  const p = dutyThread("thr_p", "Rain gauge log", "2026-11-02T00:00:00.000Z", [{ status: "paused" }]);
  seed([{ ...t, duty: { ...t.duty!, schedulesOff: true } }, { ...p, duty: { ...p.duty!, schedulesOff: true } }]);
  const calls: Array<{ method: string; url: string }> = [];
  const host = render(calls);
  expect(host.querySelector('[data-slot="duty-off"]')?.textContent).toBe("Schedules are off");
  expect(host.querySelector('[data-slot="duty-next"]') === null).toBe(true);
  expect(rowOf(host, "thr_a").textContent).not.toContain(formatDue(t.duty!.schedules[0]!.nextDueAt!, Date.now()));
  const buttons = [button(rowOf(host, "thr_a"), "Run now")!, button(rowOf(host, "thr_a"), "Pause")!, button(rowOf(host, "thr_p"), "Resume")!];
  expect(buttons.map((b) => b.disabled)).toStrictEqual([true, true, true]);
  for (const b of buttons) {
    await act(async () => { b.click(); });
  }
  await settle(5);
  expect(calls.filter((c) => c.method === "POST")).toStrictEqual([]);
});

test("a thread with several schedules shows under Failing when one of them fails, and its row speaks for the failing one", () => {
  seed([dutyThread("thr_m", "greenhouse checks", "2026-11-01T00:00:00.000Z", [{ name: "moisture", lastOutcome: "quiet" }, { name: "light", lastOutcome: "failed", consecutiveFailures: 3 }])]);
  const host = render();
  expect(chips(host)).toEqual(["All 1", "Failing 1"]);
  const outcome = rowOf(host, "thr_m").querySelector('[data-slot="duty-outcome"]')!;
  expect([outcome.textContent, outcome.className.includes("text-destructive")]).toEqual(["Failed ×3", true]);
});

test("live search filters both duty cards and the upcoming timeline, with Esc clear and empty-state reset", () => {
  seed(three());
  const host = render();
  const search = host.querySelector<HTMLInputElement>('[data-slot="duty-search"]')!;
  const setSearch = (val: string) => act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(search, val);
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
  });

  setSearch("compost");
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_b"]);
  expect([...host.querySelectorAll<HTMLElement>('[data-slot="duty-timeline-item"]')].map((el) => el.dataset.threadId)).toEqual(["thr_b"]);

  setSearch("nothing-matches-this");
  expect(rows(host)).toHaveLength(0);
  expect(host.querySelector('[data-slot="duty-no-match"]')).not.toBeNull();
  act(() => { button(host, "Clear filters")!.click(); });
  expect(rows(host)).toHaveLength(3);

  setSearch("sensors");
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_a"]);
  act(() => { search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(rows(host)).toHaveLength(3);
});

test("upcoming timeline sorts soonest first, Hide <=15m toggles frequent schedules, and clicking an item opens that duty's checks", async () => {
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tLate = dutyThread("thr_late", "Nightly docs", "2026-11-01T00:00:00.000Z", [{
    name: "docs", cron: "0 4 * * *", cronText: "Daily 04:00", timezone: localTz, nextDueAt: soon(5),
    recentOutcomes: ["quiet", "woke", "quiet", "failed", "woke", "quiet"]
  }]);
  const tFast = dutyThread("thr_fast", "Approval poll", "2026-11-02T00:00:00.000Z", [{
    name: "poll", cron: "*/2 * * * *", cronText: "Every 2 min", timezone: localTz, nextDueAt: soon(0.05),
    recentOutcomes: ["quiet", "woke"]
  }]);
  seed([tLate, tFast]);
  const host = render();

  // Cards render recent rhythm sparklines.
  const lateSpark = [...rowOf(host, "thr_late").querySelectorAll<HTMLElement>('[data-slot="duty-sparkline"] [data-spark]')].map((el) => el.dataset.spark);
  expect(lateSpark).toEqual(["quiet", "woke", "quiet", "fail", "woke", "quiet"]);

  // Right timeline orders soonest first (thr_fast before thr_late).
  const timelineIds = () => [...host.querySelectorAll<HTMLElement>('[data-slot="duty-timeline-item"]')].map((el) => el.dataset.threadId);
  expect(timelineIds()).toEqual(["thr_fast", "thr_late"]);

  // Hide <=15m button hides thr_fast from timeline only (left cards stay untouched).
  const hideBtn = host.querySelector<HTMLButtonElement>('[data-slot="duty-hide-frequent"]')!;
  expect(hideBtn.textContent).toBe("Hide ≤15m (1)");
  act(() => { hideBtn.click(); });
  expect(timelineIds()).toEqual(["thr_late"]);
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_late", "thr_fast"]);
  act(() => { hideBtn.click(); });
  expect(timelineIds()).toEqual(["thr_fast", "thr_late"]);

  // Clicking a timeline item opens that duty's checks drawer.
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-timeline-item"][data-thread-id="thr_late"]')!.click(); });
  await settle(10);
  expect(host.querySelector('[data-slot="duty-runs"]')).not.toBeNull();
});

test("clicking a 24h density bar filters both cards and individual timeline schedules to that local hour and can be cleared", () => {
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tMulti = dutyThread("thr_4", "Multi-schedule audit", "2026-11-01T00:00:00.000Z", [
    { name: "dawn", cron: "0 4 * * *", cronText: "Daily 04:00", timezone: localTz, nextDueAt: soon(3) },
    { name: "midmorning", cron: "0 10 * * *", cronText: "Daily 10:00", timezone: localTz, nextDueAt: soon(6) }
  ]);
  const tTen = dutyThread("thr_10", "Ten AM sync", "2026-11-02T00:00:00.000Z", [{
    name: "sync", cron: "0 10 * * *", cronText: "Daily 10:00", timezone: localTz, nextDueAt: soon(7)
  }]);
  seed([tMulti, tTen]);
  const host = render();

  // Upcoming 24h schedule chart keeps the fixed 00–23 day axis.
  const upcomingAxis = [...host.querySelectorAll<HTMLElement>('[data-slot="duty-density-axis"] span')].map((s) => s.textContent);
  expect(upcomingAxis).toEqual(["00", "06", "12", "18", "23"]);

  const bar4 = host.querySelector<HTMLButtonElement>('[data-slot="duty-density-bar"][data-hour="4"]')!;
  act(() => { bar4.click(); });
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_4"]);
  // Only the 04:00 schedule of thr_4 stays in the timeline, matching the bucket's count of 1.
  expect([...host.querySelectorAll<HTMLElement>('[data-slot="duty-timeline-item"]')].map((el) => el.dataset.scheduleId)).toEqual(["thr_4_s0"]);
  expect(host.querySelector('[data-slot="duty-hour-chip"]')?.textContent).toContain("04:00");

  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-hour-chip"]')!.click(); });
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_4", "thr_10"]);
  expect(host.querySelectorAll('[data-slot="duty-timeline-item"]')).toHaveLength(3);
});

test("Wakes tab shows past woken/failed checks with report badges, Failed filter, 24h hour filter, expandable detail, and search sync", async () => {
  const nowMs = new Date(2026, 11, 16, 17, 30, 0).getTime();
  setSystemTime(new Date(nowMs));
  onCleanup(() => setSystemTime());

  seed(three());
  const wakeEvents: DutyWakeEventDto[] = [
    {
      id: 103, scheduleId: "thr_b_s0", scheduleName: "compost", threadId: "thr_b", threadTitle: "Compost bin",
      startedAt: new Date(2026, 11, 16, 16, 5, 0).toISOString(),
      finishedAt: new Date(2026, 11, 16, 16, 5, 4).toISOString(),
      outcome: "failed", durationMs: 4200, line: "exit 1: ETIMEDOUT\nstack trace line", missed: 0, reportOutcome: null
    },
    {
      id: 102, scheduleId: "thr_a_s0", scheduleName: "sensors", threadId: "thr_a", threadTitle: "Greenhouse sensor watch",
      startedAt: new Date(2026, 11, 16, 14, 10, 0).toISOString(),
      finishedAt: new Date(2026, 11, 16, 14, 10, 2).toISOString(),
      outcome: "woke", durationMs: 2100, line: "temp spike 42C in bed #3", missed: 0, reportOutcome: "sent"
    },
    {
      id: 101, scheduleId: "thr_a_s0", scheduleName: "sensors", threadId: "thr_a", threadTitle: "Greenhouse sensor watch",
      startedAt: new Date(2026, 11, 15, 10, 0, 0).toISOString(),
      finishedAt: new Date(2026, 11, 15, 10, 0, 1).toISOString(),
      outcome: "manual_woke", durationMs: 900, line: "routine double check", missed: 0, reportOutcome: "no_report"
    }
  ];

  const calls: Array<{ method: string; url: string }> = [];
  const host = render(calls, (url) =>
    url.includes(API_PATHS.dutyWakes()) ? jsonResponse({ events: wakeEvents }) : jsonResponse({ runs: [] })
  );
  await settle(15);

  const wakesTab = host.querySelector<HTMLButtonElement>('[data-slot="duty-rail-tab"][data-tab="wakes"]')!;
  expect(wakesTab.textContent).toContain("Wakes");
  expect(wakesTab.textContent).toContain("3");
  act(() => { wakesTab.click(); });

  const wakeIds = () => [...host.querySelectorAll<HTMLElement>('[data-slot="duty-wake-item"]')].map((el) => Number(el.dataset.wakeId));
  const badges = () => [...host.querySelectorAll<HTMLElement>('[data-slot="duty-wake-badge"]')].map((el) => `${el.dataset.tone}:${el.textContent}`);
  expect(wakeIds()).toEqual([103, 102, 101]);
  expect(badges()).toEqual(["failed:Failed", "reported:Reported", "no_report:No report"]);

  // Clicking a wake row expands full trigger detail with schedule metadata and Open thread link.
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-wake-item"][data-wake-id="103"]')!.click(); });
  const detail = host.querySelector<HTMLElement>('[data-slot="duty-wake-detail"]')!;
  expect(detail.textContent).toContain("stack trace line");
  expect(detail.textContent).toContain("4.2s");
  expect(detail.querySelector('[data-slot="duty-wake-open-thread"]')?.textContent).toContain("Open thread");

  // Failed filter narrows to failed checks only, then toggles back.
  const failedBtn = host.querySelector<HTMLButtonElement>('[data-slot="duty-wakes-failed-only"]')!;
  expect(failedBtn.textContent).toBe("Failed(1)");
  act(() => { failedBtn.click(); });
  expect(wakeIds()).toEqual([103]);
  act(() => { failedBtn.click(); });
  expect(wakeIds()).toEqual([103, 102, 101]);

  // Rolling 24h wake chart renders chronologically with oldest on the left (17 yesterday) and Now (17 today) on the far right.
  const wakeBars = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="duty-wake-density-bar"]')];
  expect(wakeBars).toHaveLength(25);
  expect(wakeBars[0]!.dataset.hour).toBe("17");
  expect(wakeBars[24]!.dataset.hour).toBe("17");
  const axisLabels = [...host.querySelectorAll<HTMLElement>('[data-slot="duty-wake-density-axis"] span')].map((s) => s.textContent);
  expect(axisLabels).toEqual(["17", "23", "05", "11", "Now"]);

  // Clicking a 24h wake density bar filters to wakes in that rolling 24h hour bucket and can be cleared.
  const bar14 = host.querySelector<HTMLButtonElement>('[data-slot="duty-wake-density-bar"][data-hour="14"]')!;
  act(() => { bar14.click(); });
  expect(wakeIds()).toEqual([102]);
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-wake-hour-clear"]')!.click(); });
  expect(wakeIds()).toEqual([103, 102, 101]);

  // Search box matches wake trigger output ("42C") even when it is not in the duty's title or brief.
  const search = host.querySelector<HTMLInputElement>('[data-slot="duty-search"]')!;
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(search, "42C");
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  expect(wakeIds()).toEqual([102]);
});

test("on a narrow screen, stacked view tabs expand cleanly to Duties, Upcoming, and Wakes with no nested rail tabs", async () => {
  onCleanup(fakePhoneWidth());
  seed(three());
  const wakeEvents: DutyWakeEventDto[] = [
    {
      id: 201, scheduleId: "thr_a_s0", scheduleName: "sensors", threadId: "thr_a", threadTitle: "Greenhouse sensor watch",
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      outcome: "woke", durationMs: 500, line: "sensor alert", missed: 0, reportOutcome: "sent"
    }
  ];
  const host = render([], (url) =>
    url.includes(API_PATHS.dutyWakes()) ? jsonResponse({ events: wakeEvents }) : jsonResponse({ runs: [] })
  );
  await settle(15);

  const viewTabs = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="duty-view-tab"]')];
  expect(viewTabs.map((t) => t.dataset.tab)).toEqual(["duties", "upcoming", "wakes"]);
  act(() => { viewTabs[2]!.click(); });
  expect(host.querySelectorAll('[data-slot="duty-rail-tab"]')).toHaveLength(0);
  expect(host.querySelectorAll('[data-slot="duty-wake-item"]')).toHaveLength(1);
});

test("when wakes response does not span the full 24h, the chart discloses partial coverage and marks earlier hours uncovered", async () => {
  const nowMs = new Date(2026, 11, 16, 17, 30, 0).getTime();
  setSystemTime(new Date(nowMs));
  onCleanup(() => setSystemTime());

  seed(three());
  const coveredSince = new Date(2026, 11, 16, 15, 10, 0).toISOString();
  const wakeEvents: DutyWakeEventDto[] = [
    {
      id: 301, scheduleId: "thr_a_s0", scheduleName: "sensors", threadId: "thr_a", threadTitle: "Greenhouse sensor watch",
      startedAt: new Date(2026, 11, 16, 16, 5, 0).toISOString(),
      finishedAt: new Date(2026, 11, 16, 16, 5, 1).toISOString(),
      outcome: "woke", durationMs: 1000, line: "busy wake", missed: 0, reportOutcome: "sent"
    }
  ];
  const host = render([], (url) =>
    url.includes(API_PATHS.dutyWakes())
      ? jsonResponse({ events: wakeEvents, complete24h: false, coveredSince })
      : jsonResponse({ runs: [] })
  );
  await settle(15);

  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-rail-tab"][data-tab="wakes"]')!.click(); });
  expect(host.querySelector('[data-slot="duty-wake-density-title"]')?.textContent).toBe("Latest 1 wakes (since 15:10)");
  const bar10 = host.querySelector<HTMLButtonElement>('[data-slot="duty-wake-density-bar"][data-hour="10"]')!;
  const bar16 = host.querySelector<HTMLButtonElement>('[data-slot="duty-wake-density-bar"][data-hour="16"]')!;
  expect(bar10.dataset.coverage).toBe("uncovered");
  expect(bar10.disabled).toBe(true);
  expect(bar10.title).toContain("Outside latest 1 wakes");
  expect(bar16.dataset.coverage).toBe("complete");
  expect(bar16.disabled).toBe(false);
});

test("a late non-sent dutyReportRecorded SSE event refreshes wake history on an already-idle thread", async () => {
  seed(three());
  let reportOutcome: DutyWakeEventDto["reportOutcome"] = null;
  const host = render([], (url) =>
    url.includes(API_PATHS.dutyWakes())
      ? jsonResponse({
          events: [{
            id: 401, scheduleId: "thr_a_s0", scheduleName: "sensors", threadId: "thr_a", threadTitle: "Greenhouse sensor watch",
            startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
            outcome: "woke", durationMs: 500, line: "sensor alert", missed: 0, reportOutcome
          }],
          complete24h: true,
          coveredSince: null
        })
      : jsonResponse({ runs: [] })
  );
  await settle(15);

  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-rail-tab"][data-tab="wakes"]')!.click(); });
  expect(host.querySelector('[data-slot="duty-wake-badge"]')?.textContent).toBe("Woke");

  const source = new EventTarget();
  attachSnapshotSseListeners(source as unknown as EventSource, {
    cancelled: () => false,
    setConnection: () => {},
    onReconnect: () => {}
  });
  reportOutcome = "no_report";
  act(() => {
    source.dispatchEvent(new MessageEvent(SSE_EVENTS.dutyReportRecorded, {
      data: JSON.stringify({ threadId: "thr_a", messageId: "msg_1", outcome: "no_report" })
    }));
  });
  await settle(15);

  expect(host.querySelector('[data-slot="duty-wake-badge"]')?.textContent).toBe("No report");
});

test("desktop timeline rail sizes to viewport height instead of fixed 520px, and card meta aligns with the 20px state-mark rail", async () => {
  seed(three());
  const host = render();
  await settle(15);

  const rail = host.querySelector<HTMLElement>('[data-slot="duty-timeline"]')!;
  const list = host.querySelector<HTMLElement>('[data-slot="duty-timeline-list"]')!;
  const meta = host.querySelector<HTMLElement>('[data-slot="duty-meta"]')!;

  expect(rail.className.split(/\s+/)).toEqual(expect.arrayContaining(["sticky", "top-2", "max-h-[max(280px,calc(100dvh-128px))]"]));
  expect(list.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto"]));
  expect(list.className.includes("max-h-[520px]")).toBe(false);
  expect(meta.className.split(/\s+/)).toContain("ml-5");
});

test("toggling Failed during an hour rollover keeps the wakes chart anchored to unfiltered wakes and preserves the selected hour", async () => {
  const nowMs = new Date(2026, 11, 16, 17, 59, 55).getTime();
  setSystemTime(new Date(nowMs));
  onCleanup(() => setSystemTime());

  seed(three());
  const wakeEvents: DutyWakeEventDto[] = [
    {
      id: 502, scheduleId: "thr_a_s0", scheduleName: "sensors", threadId: "thr_a", threadTitle: "Greenhouse sensor watch",
      startedAt: new Date(2026, 11, 16, 18, 0, 2).toISOString(),
      finishedAt: new Date(2026, 11, 16, 18, 0, 3).toISOString(),
      outcome: "woke", durationMs: 1000, line: "fresh 18:00 wake", missed: 0, reportOutcome: "sent"
    },
    {
      id: 501, scheduleId: "thr_b_s0", scheduleName: "compost", threadId: "thr_b", threadTitle: "Compost bin",
      startedAt: new Date(2026, 11, 16, 16, 10, 0).toISOString(),
      finishedAt: new Date(2026, 11, 16, 16, 10, 4).toISOString(),
      outcome: "failed", durationMs: 4000, line: "earlier failure", missed: 0, reportOutcome: null
    }
  ];
  const host = render([], (url) =>
    url.includes(API_PATHS.dutyWakes()) ? jsonResponse({ events: wakeEvents }) : jsonResponse({ runs: [] })
  );
  await settle(15);

  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-rail-tab"][data-tab="wakes"]')!.click(); });
  const bars = () => [...host.querySelectorAll<HTMLButtonElement>('[data-slot="duty-wake-density-bar"]')];
  expect(bars()[bars().length - 1]!.dataset.hour).toBe("18");

  // Select the 18:00 bucket, then toggle Failed: the chart must stay anchored at 18:00
  // and keep the 18:00 filter active (showing 0 failures instead of leaking 16:10's failure).
  act(() => { bars()[bars().length - 1]!.click(); });
  expect([...host.querySelectorAll<HTMLElement>('[data-slot="duty-wake-item"]')].map((el) => Number(el.dataset.wakeId))).toEqual([502]);

  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-wakes-failed-only"]')!.click(); });
  expect(bars()[bars().length - 1]!.dataset.hour).toBe("18");
  expect(host.querySelector('[data-slot="duty-wake-hour-clear"]')?.textContent).toContain("18:00 · 0 wakes");
  expect(host.querySelectorAll('[data-slot="duty-wake-item"]')).toHaveLength(0);
});

test("clock skew tolerance is applied once so chained near-midnight wakes do not shift the chart clock on filter toggle", async () => {
  const nowMs = new Date(2026, 11, 16, 23, 58, 55).getTime();
  setSystemTime(new Date(nowMs));
  onCleanup(() => setSystemTime());

  seed(three());
  const wakeEvents: DutyWakeEventDto[] = [
    {
      // 67s ahead of `now` — outside the 60s skew window relative to `now`, must NOT advance clock to 00:00 via chained skew.
      id: 602, scheduleId: "thr_a_s0", scheduleName: "sensors", threadId: "thr_a", threadTitle: "Greenhouse sensor watch",
      startedAt: new Date(2026, 11, 17, 0, 0, 2).toISOString(),
      finishedAt: new Date(2026, 11, 17, 0, 0, 3).toISOString(),
      outcome: "woke", durationMs: 1000, line: "beyond skew wake", missed: 0, reportOutcome: "sent"
    },
    {
      // 55s ahead of `now` — within the 60s skew window; advances shared clock once to 23:59:50.
      id: 601, scheduleId: "thr_b_s0", scheduleName: "compost", threadId: "thr_b", threadTitle: "Compost bin",
      startedAt: new Date(2026, 11, 16, 23, 59, 50).toISOString(),
      finishedAt: new Date(2026, 11, 16, 23, 59, 54).toISOString(),
      outcome: "failed", durationMs: 4000, line: "within skew failure", missed: 0, reportOutcome: null
    }
  ];
  const host = render([], (url) =>
    url.includes(API_PATHS.dutyWakes()) ? jsonResponse({ events: wakeEvents }) : jsonResponse({ runs: [] })
  );
  await settle(15);

  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-rail-tab"][data-tab="wakes"]')!.click(); });
  const bars = () => [...host.querySelectorAll<HTMLButtonElement>('[data-slot="duty-wake-density-bar"]')];
  expect(bars()[bars().length - 1]!.dataset.hour).toBe("23");
  expect(host.querySelector('[data-slot="duty-wake-density-now"]')?.textContent).toBe("Now 23:00");

  act(() => { bars()[bars().length - 1]!.click(); });
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-wakes-failed-only"]')!.click(); });
  expect(bars()[bars().length - 1]!.dataset.hour).toBe("23");
  expect([...host.querySelectorAll<HTMLElement>('[data-slot="duty-wake-item"]')].map((el) => Number(el.dataset.wakeId))).toEqual([601]);
});

test("Wakes header renders the final bucket's formatted label during sub-hour DST spring-forward", async () => {
  const prevTz = process.env.TZ;
  process.env.TZ = "Australia/Lord_Howe";
  onCleanup(() => {
    setSystemTime();
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  });

  seed(three());
  // Spring-forward: 2026-10-03T15:45Z is Oct 4 02:45 UTC+11; current slot starts at 02:30 (not nonexistent 02:00).
  setSystemTime(new Date("2026-10-03T15:45:00.000Z"));
  const host = render([], (url) =>
    url.includes(API_PATHS.dutyWakes()) ? jsonResponse({ events: [] }) : jsonResponse({ runs: [] })
  );
  await settle(15);
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-rail-tab"][data-tab="wakes"]')!.click(); });
  expect(host.querySelector('[data-slot="duty-wake-density-now"]')?.textContent).toBe("Now 02:30");
});

test("Wakes header renders the final bucket's formatted label during sub-hour DST fall-back", async () => {
  const prevTz = process.env.TZ;
  process.env.TZ = "Australia/Lord_Howe";
  onCleanup(() => {
    setSystemTime();
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  });

  seed(three());
  // Fall-back: 2026-04-04T15:15Z is Apr 5 01:45 UTC+10:30; current slot starts at 01:30 (not 01:00).
  setSystemTime(new Date("2026-04-04T15:15:00.000Z"));
  const host = render([], (url) =>
    url.includes(API_PATHS.dutyWakes()) ? jsonResponse({ events: [] }) : jsonResponse({ runs: [] })
  );
  await settle(15);
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="duty-rail-tab"][data-tab="wakes"]')!.click(); });
  expect(host.querySelector('[data-slot="duty-wake-density-now"]')?.textContent).toBe("Now 01:30");
});

test("decluttered Option A cards omit frequent badges and rail footers, show relative-only countdown that toggles checks, and keep non-failed outcomes inline", async () => {
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tFast = dutyThread("thr_fast", "Approval poll", "2026-11-01T00:00:00.000Z", [{
    name: "poll", cron: "*/5 * * * *", cronText: "Every 5 min", timezone: localTz,
    nextDueAt: soon(0.08), lastOutcome: "woke", lastRunAt: soon(-0.05)
  }]);
  const tFail = dutyThread("thr_fail", "Webhook DLQ", "2026-11-02T00:00:00.000Z", [{
    name: "dlq", cron: "*/15 * * * *", cronText: "Every 15 min", timezone: localTz,
    nextDueAt: soon(0.2), lastOutcome: "failed", consecutiveFailures: 2, lastRunAt: soon(-0.1)
  }]);
  seed([tFast, tFail]);
  const host = render();
  await settle(10);

  // No ↻Nm frequency badge clutter on cards or upcoming timeline rows.
  expect(host.querySelector('[data-slot="duty-freq-badge"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="duty-timeline"]')?.textContent).not.toContain("↻5m");
  expect(host.querySelector('[data-slot="duty-timeline"]')?.textContent).not.toContain("Next run per active schedule");

  // Failed outcome keeps its destructive pill; woke outcome is plain colored text.
  const wokeOutcome = rowOf(host, "thr_fast").querySelector<HTMLElement>('[data-slot="duty-outcome"]')!;
  const failOutcome = rowOf(host, "thr_fail").querySelector<HTMLElement>('[data-slot="duty-outcome"]')!;
  expect(wokeOutcome.className).toContain("text-primary-soft");
  expect(wokeOutcome.className).not.toContain("rounded-[5px]");
  expect(failOutcome.className).toContain("text-destructive");
  expect(failOutcome.className).toContain("rounded-[5px]");

  // Countdown shows relative time only (absolute clock in title) and clicking it expands the card.
  const countdown = rowOf(host, "thr_fast").querySelector<HTMLElement>('[data-slot="duty-countdown"]')!;
  expect(countdown.textContent).toMatch(/^in \d+m$/);
  expect(countdown.title).toContain("Next check ");
  act(() => { countdown.click(); });
  await settle(10);
  expect(host.querySelector('[data-slot="duty-runs"]') !== null).toBe(true);
});
