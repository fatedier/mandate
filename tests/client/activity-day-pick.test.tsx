import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation } from "react-router";
import type { ActivityAgentRowDto, ActivitySummaryResponse } from "@shared/api-contracts";
import { ActivityPage } from "@/routes/activity/ActivityPage";
import { activitySummaryCache } from "@/routes/activity/useActivitySummary";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { emptyLedger } from "../helpers/activity-ledger.js";

// Picking one day on the Overview: its bar is the picked one, the figures and
// the sections below are that day's, and the chip steps and clears it.

const D1 = "2026-10-23";
const D2 = "2026-10-24";
const D3 = "2026-10-25";

const spend = (micros: number, priced: number): ActivitySummaryResponse["spend"] => ({
  micros, reportedMicros: 0, estimated: true, pricedCalls: priced, unpricedCalls: 0, includedCalls: 0, pendingCalls: 0
});
const row = (date: string, calls: number) => ({
  date, calls, failed: 0, inputTokens: 1000 * calls, outputTokens: 100 * calls, cacheReadTokens: 500 * calls, p50Ms: 1, p95Ms: 1
});
const managers = (calls: number, micros: number): ActivityAgentRowDto => ({
  role: "managers",
  calls,
  inputTokens: 1000 * calls,
  outputTokens: 100 * calls,
  spendMicros: micros,
  expiredExtraMicros: 0,
  expiredCalls: 0,
  money: "spend"
});

const WINDOW: ActivitySummaryResponse = {
  days: 30,
  day: null,
  models: [{ key: "gw / claude-test", provider: "gw", model: "claude-test", calls: 60, inputTokens: 60_000, outputTokens: 6_000 }],
  ledger: emptyLedger({
    previousSpendMicros: 9_000_000,
    days: [D1, D2, D3].map((date, i) => ({
      date,
      spendMicros: (i + 1) * 1_000_000,
      expiredExtraMicros: 0,
      expiredCalls: 0,
      expiredRewrittenTokens: 0
    })),
    agents: [managers(60, 6_000_000)]
  }),
  spend: spend(6_000_000, 60),
  daily: [row(D1, 10), row(D2, 20), row(D3, 30)],
  dates: [D1, D2, D3],
  group: "model",
  groups: [
    {
      key: "gw / claude-test",
      label: "gw / claude-test",
      provider: "gw",
      model: "claude-test",
      calls: 60,
      failed: 0,
      p50Ms: 1200,
      ttftP95Ms: 400,
      tokensPerSecondP50: 42.5,
      inputTokens: 60_000,
      outputTokens: 6_000,
      cacheReadTokens: 30_000,
      reasons: [],
      spendMicros: 6_000_000,
      spendEstimated: true,
      pricedCalls: 60,
      unpricedCalls: 0,
      includedCalls: 0
    }
  ]
};

function dayAnswer(date: string, calls: number, micros: number): ActivitySummaryResponse {
  return {
    ...WINDOW,
    day: date,
    daily: [row(date, calls)],
    dates: [date],
    spend: spend(micros, calls),
    groups: [
      {
        ...WINDOW.groups[0]!,
        calls,
        inputTokens: 1000 * calls,
        outputTokens: 100 * calls,
        cacheReadTokens: 500 * calls,
        spendMicros: micros,
        pricedCalls: calls
      }
    ],
    ledger: emptyLedger({
      days: [{ date, spendMicros: micros, expiredExtraMicros: 500_000, expiredCalls: 3, expiredRewrittenTokens: 300_000 }],
      agents: [managers(calls, micros)],
      cache: {
        rows: [{ kind: "expired", calls: 3, pricedCalls: 3, rewrittenTokens: 300_000, extraMicros: 500_000, topFamily: null }],
        expiredWithinHour: 2, medianExpiredIdleMs: 600_000, wrote1h: false
      }
    })
  };
}
const DAYS: Record<string, ActivitySummaryResponse> = {
  [D1]: dayAnswer(D1, 10, 1_000_000),
  [D2]: dayAnswer(D2, 20, 2_000_000),
  [D3]: dayAnswer(D3, 30, 3_000_000)
};

let search = "";
let asked: URLSearchParams[] = [];
let holdDays = false;
let failDays = false;
const holdWindows = new Set<number>();
const held: Array<() => void> = [];

function LocationProbe() {
  search = useLocation().search;
  return null;
}

afterEach(() => {
  runCleanups();
  activitySummaryCache.clear();
  asked = [];
  holdDays = false;
  failDays = false;
  holdWindows.clear();
  held.length = 0;
});

async function renderPage(entry = "/activity", window: ActivitySummaryResponse = WINDOW): Promise<HTMLElement> {
  mockFetch(({ url }) => {
    if (!url.includes("/api/activity/summary")) return jsonResponse(url.includes("/api/activity/calls") ? { calls: [] } : { ok: true });
    const query = new URL(url, "http://x").searchParams;
    asked.push(query);
    const day = query.get("day");
    const days = Number(query.get("days"));
    if (!day && holdWindows.has(days)) return new Promise<Response>((resolve) => held.push(() => resolve(jsonResponse({ ...window, days }))));
    if (!day) return jsonResponse({ ...window, days });
    if (failDays) return jsonResponse({ error: "database is locked" }, 500);
    if (!holdDays) return jsonResponse({ ...DAYS[day], days });
    return new Promise<Response>((resolve) => held.push(() => resolve(jsonResponse({ ...DAYS[day], days }))));
  });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={[entry]}>
      <LocationProbe />
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <ActivityPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  return host;
}

const bar = (page: HTMLElement, date: string) => page.querySelector<HTMLElement>(`[data-usage-day="${date}"]`)!;
const chip = (page: HTMLElement) => page.querySelector<HTMLElement>('[data-slot="activity-day-chip"]');
const button = (page: HTMLElement, label: string) => page.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const totalByLabel = (page: HTMLElement, label: string) =>
  [...page.querySelectorAll('[data-slot="activity-total"]')].find((el) => el.children[1]?.textContent === label)?.firstElementChild?.textContent ?? null;
const meta = (page: HTMLElement) => page.querySelector('[data-slot="section-meta"]')!.textContent;
const pickedDay = () => new URLSearchParams(search).get("day");

async function click(element: HTMLElement): Promise<void> {
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
}

test("a bar picks its day: the figures and the sections below are that day's", async () => {
  const page = await renderPage();
  expect(totalByLabel(page, "spend")).toBe("~$6.00");
  expect(totalByLabel(page, "calls")).toBe("60");
  expect(chip(page) === null).toBe(true);

  await click(bar(page, D2));
  expect(pickedDay()).toBe(D2);
  expect(asked.at(-1)?.get("day")).toBe(D2);
  expect(asked.at(-1)?.get("tz")).toBeTruthy();
  expect(bar(page, D2).getAttribute("aria-pressed")).toBe("true");
  expect(bar(page, D1).getAttribute("aria-pressed")).toBe("false");
  expect(chip(page)?.textContent).toContain("Oct 24");
  // Touch targets for Next day and Clear stay separated on coarse pointers.
  const divider = button(page, "Next day").nextElementSibling as HTMLElement | null;
  expect(divider?.className.split(/\s+/)).toContain("pointer-coarse:mx-2");
  expect(meta(page)).toBe("one day of the last 30 days");
  expect(totalByLabel(page, "spend")).toBe("~$2.00");
  expect(totalByLabel(page, "calls")).toBe("20");
  // By agent is the day's too, not the window's.
  await click(page.querySelector<HTMLButtonElement>("#activity-breakdown-tab-agents")!);
  const byAgent = page.querySelector('[data-slot="activity-agents-table"]')!;
  expect(byAgent.textContent).toContain("~$2.00");
  expect(byAgent.textContent).not.toContain("~$6.00");
});

test("the picked bar again, or the chip's cross, goes back to the whole window", async () => {
  const page = await renderPage();
  await click(bar(page, D2));
  await click(bar(page, D2));
  expect(pickedDay()).toBe(null);
  expect(chip(page) === null).toBe(true);
  expect(totalByLabel(page, "spend")).toBe("~$6.00");

  await click(bar(page, D3));
  await click(button(page, "Show all 30 days"));
  expect(pickedDay()).toBe(null);
  expect(totalByLabel(page, "spend")).toBe("~$6.00");
});

test("the chip's arrows step a day at a time, and stop at the window's ends", async () => {
  const page = await renderPage(`/activity?day=${D2}`);
  expect(totalByLabel(page, "spend")).toBe("~$2.00");
  await click(button(page, "Previous day"));
  expect(pickedDay()).toBe(D1);
  expect(totalByLabel(page, "spend")).toBe("~$1.00");
  expect(button(page, "Previous day").disabled).toBe(true);
  expect(button(page, "Next day").disabled).toBe(false);
  await click(button(page, "Next day"));
  await click(button(page, "Next day"));
  expect(pickedDay()).toBe(D3);
  expect(button(page, "Next day").disabled).toBe(true);
});

test("while the day's answer loads, what is shown is marked as not yet the day's", async () => {
  holdDays = true;
  const page = await renderPage();
  await click(bar(page, D2));
  expect(page.querySelector('[data-slot="activity-day-pending"]') !== null).toBe(true);
  await act(async () => { held.splice(0).forEach((release) => release()); });
  await settle();
  expect(page.querySelector('[data-slot="activity-day-pending"]') === null).toBe(true);
  expect(totalByLabel(page, "spend")).toBe("~$2.00");
});

test("the log links of a picked day open the log on that day", async () => {
  const page = await renderPage(`/activity?day=${D2}`);
  const links = [...page.querySelectorAll<HTMLButtonElement>("button[data-nav-to]")].filter((b) => b.textContent?.startsWith("Open logs"));
  expect(links.length).toBeGreaterThan(0);
  for (const link of links) expect(new URL(link.dataset.navTo!, "http://x").searchParams.get("day")).toBe(D2);
  await click(page.querySelector<HTMLButtonElement>("#activity-breakdown-tab-agents")!);
  const agentRow = [...page.querySelectorAll<HTMLButtonElement>("button[data-nav-to]")].find((b) => new URL(b.dataset.navTo!, "http://x").searchParams.get("agent") === "managers")!;
  expect(new URL(agentRow.dataset.navTo!, "http://x").searchParams.get("day")).toBe(D2);
  const expiredLink = page.querySelector<HTMLButtonElement>('[data-slot="activity-expired-link"]')!;
  expect(new URL(expiredLink.dataset.navTo!, "http://x").searchParams.get("day")).toBe(D2);
  expect(new URL(expiredLink.dataset.navTo!, "http://x").searchParams.get("view")).toBe("expired");
});

test("a window change lets go of the picked day", async () => {
  const page = await renderPage(`/activity?day=${D2}`);
  const sevenDays = [...page.querySelectorAll<HTMLButtonElement>('[data-slot="activity-window"] button')].find((b) => b.textContent === "7d")!;
  await click(sevenDays);
  expect(pickedDay()).toBe(null);
});

test("a day the window does not hold is not picked, and is not asked for", async () => {
  const page = await renderPage("/activity?day=2026-01-01");
  expect(chip(page) === null).toBe(true);
  expect(totalByLabel(page, "spend")).toBe("~$6.00");
  expect(asked.some((query) => query.has("day"))).toBe(false);
});

test("Refresh asks for the picked day again as well as the window", async () => {
  const page = await renderPage(`/activity?day=${D2}`);
  const before = asked.filter((query) => query.get("day") === D2).length;
  await click(page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!);
  expect(asked.filter((query) => query.get("day") === D2).length).toBe(before + 1);
});

test("a day whose answer fails says so, with a way to try again", async () => {
  failDays = true;
  const page = await renderPage(`/activity?day=${D2}`);
  expect(page.textContent).toContain("Couldn't load this day.");
  expect(page.querySelector('[data-slot="activity-day-pending"]') !== null).toBe(true);
});

test("a refresh of a picked day that fails says so, with the day's last figures still shown", async () => {
  const page = await renderPage(`/activity?day=${D2}`);
  expect(totalByLabel(page, "spend")).toBe("~$2.00");
  failDays = true;
  await click(page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!);
  expect(page.textContent).toContain("Couldn't load this day.");
  expect(totalByLabel(page, "spend")).toBe("~$2.00");
});

test("the log links follow the day the Overview shows, not the url's word for it", async () => {
  const logLinkDays = (page: HTMLElement) => [...page.querySelectorAll<HTMLButtonElement>("button[data-nav-to]")]
    .filter((b) => new URL(b.dataset.navTo!, "http://x").searchParams.get("tab") === "logs")
    .map((b) => new URL(b.dataset.navTo!, "http://x").searchParams.get("day"));
  const outside = await renderPage("/activity?day=2026-01-01");
  expect(logLinkDays(outside).length).toBeGreaterThan(0);
  expect(logLinkDays(outside).every((day) => day === null)).toBe(true);
  runCleanups();
  activitySummaryCache.clear();
  const named = await renderPage(`/activity?tab=overview&day=${D2}`);
  expect(chip(named) !== null).toBe(true);
  expect(logLinkDays(named).every((day) => day === D2)).toBe(true);
});

test("a day's answer for another window is shown faded until this window's day arrives", async () => {
  const page = await renderPage(`/activity?day=${D3}`);
  expect(page.querySelector('[data-slot="activity-day-pending"]') === null).toBe(true);
  const sevenDays = [...page.querySelectorAll<HTMLButtonElement>('[data-slot="activity-window"] button')].find((b) => b.textContent === "7d")!;
  await click(sevenDays);
  holdDays = true;
  await click(bar(page, D3));
  expect(pickedDay()).toBe(D3);
  expect(page.querySelector('[data-slot="activity-day-pending"]') !== null).toBe(true);
  await act(async () => { held.splice(0).forEach((release) => release()); });
  await settle();
  expect(page.querySelector('[data-slot="activity-day-pending"]') === null).toBe(true);
});

test("with the new window's answer still on its way, the old window's day is not taken for the new one's", async () => {
  const page = await renderPage(`/activity?day=${D3}`);
  const sevenDays = [...page.querySelectorAll<HTMLButtonElement>('[data-slot="activity-window"] button')].find((b) => b.textContent === "7d")!;
  holdWindows.add(7);
  holdDays = true;
  await click(sevenDays);
  await click(bar(page, D3));
  expect(pickedDay()).toBe(D3);
  expect(page.querySelector('[data-slot="activity-day-pending"]') !== null).toBe(true);
});
