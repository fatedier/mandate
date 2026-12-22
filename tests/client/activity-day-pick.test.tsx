import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation } from "react-router";
import type { ActivityAgentRowDto, ActivitySummaryResponse } from "@shared/api-contracts";
import { ActivityPage } from "@/routes/activity/ActivityPage";
import { activitySummaryCache } from "@/routes/activity/useActivitySummary";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";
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
  await settleUntil(
    () => host.querySelector('[data-slot="skeleton"]') === null && host.querySelector("[data-usage-day]") !== null,
    "activity overview mounted"
  );
  await settle();
  return host;
}

const bar = (page: HTMLElement, date: string) => page.querySelector<HTMLElement>(`[data-usage-day="${date}"]`)!;
const totalByLabel = (page: HTMLElement, label: string) =>
  [...page.querySelectorAll('[data-slot="activity-total"]')].find((el) => el.children[1]?.textContent === label)?.firstElementChild?.textContent ?? null;
const pickedDay = () => new URLSearchParams(search).get("day");

async function click(element: HTMLElement): Promise<void> {
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
}

test("a window change lets go of the picked day", async () => {
  const page = await renderPage(`/activity?day=${D2}`);
  const sevenDays = [...page.querySelectorAll<HTMLButtonElement>('[data-slot="activity-window"] button')].find((b) => b.textContent === "7d")!;
  await click(sevenDays);
  expect(pickedDay()).toBe(null);
});

test("a refresh of a picked day that fails says so, with the day's last figures still shown", async () => {
  const page = await renderPage(`/activity?day=${D2}`);
  expect(totalByLabel(page, "spend")).toBe("~$2.00");
  failDays = true;
  await click(page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!);
  expect(page.textContent).toContain("Couldn't load this day.");
  expect(totalByLabel(page, "spend")).toBe("~$2.00");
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

test("picking a day mounts a single DayChip inside the Usage section header without adding a sibling row", async () => {
  const page = await renderPage("/activity");
  const usageSection = page.querySelector('[data-slot="activity-totals"]')!.closest("section")!;
  expect(usageSection.children).toHaveLength(2);
  expect(page.querySelectorAll('[data-slot="activity-day-chip"]')).toHaveLength(0);

  await click(bar(page, D2));
  expect(pickedDay()).toBe(D2);

  // Still only [section-header, section-panel] — no extra subheader row above the chart panel.
  expect(usageSection.children).toHaveLength(2);
  // Exactly one DayChip in the DOM (keeps strict Playwright locators and a11y roles unique).
  const chips = page.querySelectorAll('[data-slot="activity-day-chip"]');
  expect(chips).toHaveLength(1);
  expect(usageSection.querySelector('[data-slot="section-header"] [data-slot="activity-day-chip"]') !== null).toBe(true);
  expect(page.querySelectorAll('button[aria-label="Previous day"]')).toHaveLength(1);
  expect(page.querySelectorAll('button[aria-label="Show all 30 days"]')).toHaveLength(1);

  // Stepping and clearing via the single chip works.
  await click(page.querySelector<HTMLButtonElement>('button[aria-label="Previous day"]')!);
  expect(pickedDay()).toBe(D1);
  await click(page.querySelector<HTMLButtonElement>('button[aria-label="Show all 30 days"]')!);
  expect(pickedDay()).toBe(null);
  expect(page.querySelectorAll('[data-slot="activity-day-chip"]')).toHaveLength(0);
});
