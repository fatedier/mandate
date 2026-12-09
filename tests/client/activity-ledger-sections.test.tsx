import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { ActivityGroupDto, ActivityLedgerDto, ActivitySummaryResponse } from "@shared/api-contracts";
import { OverviewTab } from "@/routes/activity/overview/OverviewTab";
import { cacheSealPauseNote, roleLabel, verdictDescription, wakeLabel, whoList } from "@/routes/activity/ledger-copy";
import { formatClockMinutes } from "@/lib/format";
import { mountAsync } from "../helpers/mount.js";
import { emptyLedger } from "../helpers/activity-ledger.js";

const DAY_MS = 86_400_000;
const utcDay = (offset: number) => new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);

const GROUPS: ActivityGroupDto[] = [
  {
    key: "anthropic / claude-opus-5-5",
    label: "anthropic / claude-opus-5-5",
    provider: "anthropic",
    model: "claude-opus-5-5",
    calls: 500,
    failed: 3,
    p50Ms: 4200,
    ttftP95Ms: 900,
    tokensPerSecondP50: 48.2,
    inputTokens: 12_000_000,
    outputTokens: 600_000,
    cacheReadTokens: 10_200_000,
    reasons: [],
    spendMicros: 900_000_000,
    spendEstimated: true,
    pricedCalls: 500,
    unpricedCalls: 0,
    includedCalls: 0
  },
  {
    key: "codex / gpt-5.5",
    label: "codex / gpt-5.5",
    provider: "codex",
    model: "gpt-5.5",
    calls: 400,
    failed: 0,
    p50Ms: 2800,
    ttftP95Ms: 500,
    tokensPerSecondP50: 82.4,
    inputTokens: 8_000_000,
    outputTokens: 400_000,
    cacheReadTokens: 6_400_000,
    reasons: [],
    spendMicros: 0,
    spendEstimated: false,
    pricedCalls: 0,
    unpricedCalls: 0,
    includedCalls: 400
  }
];

function summary(
  ledger: Partial<ActivityLedgerDto>,
  spend: Partial<ActivitySummaryResponse["spend"]> = {},
  extra: Partial<ActivitySummaryResponse> = {}
): ActivitySummaryResponse {
  return {
    days: 7,
    ledger: emptyLedger(ledger),
    spend: { micros: 1_282_000_000, reportedMicros: 0, estimated: true, pricedCalls: 900, unpricedCalls: 0, includedCalls: 0, pendingCalls: 0, ...spend },
    daily: [
      { date: utcDay(-1), calls: 400, failed: 3, inputTokens: 8_000_000, outputTokens: 400_000, cacheReadTokens: 6_400_000, p50Ms: 1200, p95Ms: 4000 },
      { date: utcDay(0), calls: 500, failed: 0, inputTokens: 12_000_000, outputTokens: 600_000, cacheReadTokens: 10_200_000, p50Ms: 1100, p95Ms: 3800 }
    ],
    dates: [utcDay(-1), utcDay(0)],
    group: "model",
    groups: GROUPS,
    ...extra
  };
}

const LEDGER: Partial<ActivityLedgerDto> = {
  previousSpendMicros: 188_000_000,
  days: [
    { date: utcDay(-1), spendMicros: 600_000_000, expiredExtraMicros: 200_000_000, expiredCalls: 210, expiredRewrittenTokens: 35_000_000 },
    { date: utcDay(0), spendMicros: 682_000_000, expiredExtraMicros: 265_000_000, expiredCalls: 332, expiredRewrittenTokens: 61_000_000 }
  ],
  agents: [
    { role: "managers", calls: 3_700, inputTokens: 11_000_000, outputTokens: 500_000, spendMicros: 506_000_000, expiredExtraMicros: 301_000_000, expiredCalls: 310, money: "spend" },
    { role: "personal_agent", calls: 5_185, inputTokens: 8_900_000, outputTokens: 480_000, spendMicros: 505_000_000, expiredExtraMicros: 163_000_000, expiredCalls: 232, money: "spend" },
    { role: "purpose:some_new_purpose", calls: 2, inputTokens: 100_000, outputTokens: 20_000, spendMicros: 10_000, expiredExtraMicros: 0, expiredCalls: 0, money: "spend" }
  ],
  cache: {
    rows: [
      { kind: "expired", calls: 542, pricedCalls: 542, rewrittenTokens: 96_000_000, extraMicros: 465_000_000, topFamily: null },
      { kind: "not_reused", calls: 450, pricedCalls: 450, rewrittenTokens: 30_000_000, extraMicros: 83_000_000, topFamily: "gpt" }
    ],
    expiredWithinHour: 504,
    medianExpiredIdleMs: 15 * 60_000,
    wrote1h: false
  },
  priceDataDate: "2026-01-02",
  claudeWriteReadRatio: 25
};

async function render(
  data: ActivitySummaryResponse,
  opts: { entry?: string; modelFilter?: { provider: string | null; model: string } | null; onSelectModel?: (f: { provider: string | null; model: string } | null) => void } = {}
): Promise<HTMLElement> {
  const view = await mountAsync(
    <MemoryRouter initialEntries={[opts.entry ?? "/activity?days=7"]}>
      <OverviewTab data={data} loading={false} modelFilter={opts.modelFilter ?? null} onSelectModel={opts.onSelectModel} />
    </MemoryRouter>
  );
  return view.host;
}

const sectionTitles = (page: HTMLElement) =>
  Array.from(page.querySelectorAll('[data-slot="section-title"]')).map((n) => n.textContent);

const breakdownTabLabels = (page: HTMLElement) =>
  Array.from(page.querySelectorAll('[data-slot="activity-breakdown-tabs"] [role="tab"]'))
    .map((n) => n.childNodes[0]?.textContent ?? "");

async function openBreakdownTab(page: HTMLElement, id: "primary" | "agents") {
  const tab = page.querySelector<HTMLButtonElement>(`#activity-breakdown-tab-${id}`)!;
  await act(async () => { tab.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

test("Overview shows Usage above tabbed Models and By agent breakdown, with estimate footnote", async () => {
  const page = await render(summary(LEDGER));
  expect(sectionTitles(page)).toEqual(["Usage"]);
  expect(breakdownTabLabels(page)).toEqual(["Models", "By agent"]);
  expect(page.querySelector('[data-slot="activity-models-table"]') !== null).toBe(true);
  expect(page.querySelector('[data-slot="activity-agents-table"]') === null).toBe(true);
  await openBreakdownTab(page, "agents");
  expect(page.querySelector('[data-slot="activity-agents-table"]') !== null).toBe(true);
  expect(page.querySelector('[data-slot="activity-models-table"]') === null).toBe(true);
  expect(page.textContent).toContain("~ marks an estimate at list prices (LiteLLM, models.dev and OpenRouter, Jan 2), not a bill.");
});

test("cache hit KPI carries clickable amber cache-expired summary linking to Logs Cache expired", async () => {
  const page = await render(summary(LEDGER));
  const link = page.querySelector<HTMLButtonElement>('[data-slot="activity-expired-link"]')!;
  expect(link !== null).toBe(true);
  expect(link.textContent).toContain("~$465.00 expired · 542 calls");
  const params = new URL(link.dataset.navTo!, "http://x").searchParams;
  expect([params.get("tab"), params.get("view"), params.get("days")]).toEqual(["logs", "expired", "7"]);
});

test("toggling chart metric to Spend draws amber cache-expired base and updates legend", async () => {
  const page = await render(summary(LEDGER));
  expect(page.querySelector('[data-usage-chart="tokens"]') !== null).toBe(true);
  const spendBtn = [...page.querySelectorAll<HTMLButtonElement>('[data-slot="activity-metric-toggle"] button')].find((b) => b.textContent === "Spend")!;
  await act(async () => { spendBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(page.querySelector('[data-usage-chart="spend"]') !== null).toBe(true);
  const expired = [...page.querySelectorAll<HTMLElement>("[data-spend-expired]")].map((b) => b.style.height);
  expect(expired).toEqual([`${(200 / 600) * 100}%`, `${(265 / 682) * 100}%`]);
  expect(page.textContent).toContain("Cache expired");
  expect(page.textContent).toContain("Rest of spend");
});

test("plan-included model shows Included spend, token-based cache-expired jump, and disables Spend chart toggle", async () => {
  const page = await render(summary({
    priceDataDate: "2026-01-02",
    agents: [{ role: "workers", calls: 12, inputTokens: 600_000, outputTokens: 20_000, spendMicros: 0, expiredExtraMicros: 0, expiredCalls: 2, money: "included" }],
    cache: { rows: [{ kind: "expired", calls: 2, pricedCalls: 0, rewrittenTokens: 200_000, extraMicros: 0, topFamily: null }], expiredWithinHour: 2, medianExpiredIdleMs: 600_000, wrote1h: false }
  }, { micros: 0, estimated: false, pricedCalls: 0, includedCalls: 12 }));

  const spendBtn = [...page.querySelectorAll<HTMLButtonElement>('[data-slot="activity-metric-toggle"] button')].find((b) => b.textContent === "Spend")!;
  expect(spendBtn.disabled).toBe(true);
  expect(page.textContent).toContain("Included");
  const link = page.querySelector<HTMLAnchorElement>('[data-slot="activity-expired-link"]')!;
  expect(link.textContent).toContain("2 expired · 200.0k tok");
  expect(page.textContent).not.toContain("~ marks an estimate");
});

test("Models table sorts by Input/Spend/Calls, shows Included for plan models, and clicks drill into a model", async () => {
  const picked: Array<{ provider: string | null; model: string } | null> = [];
  const page = await render(summary(LEDGER), { onSelectModel: (f) => picked.push(f) });

  const rowKeys = () => [...page.querySelectorAll("[data-model-row]")].map((r) => r.getAttribute("data-model-row"));
  expect(rowKeys()).toEqual(["anthropic / claude-opus-5-5", "codex / gpt-5.5"]);
  expect(page.querySelector('[data-model-row="codex / gpt-5.5"]')?.textContent).toContain("Included");

  // Click Input header to flip to ascending order.
  const inputSort = page.querySelector<HTMLButtonElement>('button[data-sort="tokens"]')!;
  await act(async () => { inputSort.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(rowKeys()).toEqual(["codex / gpt-5.5", "anthropic / claude-opus-5-5"]);

  // Click model row to select it.
  const targetRow = page.querySelector<HTMLElement>('[data-model-row="codex / gpt-5.5"]')!;
  await act(async () => { targetRow.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(picked).toEqual([{ provider: "codex", model: "gpt-5.5" }]);
});

test("clicking a legacy model row without a connection encodes provider as '' instead of wildcard null", async () => {
  const picked: Array<{ provider: string | null; model: string } | null> = [];
  const legacyGroup: ActivityGroupDto = {
    ...GROUPS[0]!,
    key: "null / claude-opus-5-5",
    label: "claude-opus-5-5",
    provider: null,
    model: "claude-opus-5-5"
  };
  const page = await render(summary(LEDGER, {}, { groups: [legacyGroup, GROUPS[0]!] }), { onSelectModel: (f) => picked.push(f) });
  const legacyRow = page.querySelector<HTMLElement>('[data-model-row="null / claude-opus-5-5"]')!;
  const legacyLogsLink = legacyRow.querySelector<HTMLButtonElement>('[data-model-logs="null / claude-opus-5-5"]')!;
  const legacyLogsParams = new URL(legacyLogsLink.dataset.navTo!, "http://x").searchParams;
  expect(legacyLogsParams.has("provider")).toBe(true);
  expect(legacyLogsParams.get("provider")).toBe("");
  expect(legacyLogsParams.get("model")).toBe("claude-opus-5-5");

  await act(async () => { legacyRow.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(picked).toEqual([{ provider: "", model: "claude-opus-5-5" }]);
});

test("legacy single-model overview (provider='') preserves empty provider param in daily, expired, and agent Logs links", async () => {
  const filter = { provider: "", model: "claude-opus-5-5" };
  const page = await render(summary(LEDGER, {}, { filter }), { modelFilter: filter });

  const dailyAndExpired = [
    page.querySelector<HTMLButtonElement>(`[data-daily-row="${utcDay(0)}"] button[data-nav-to]`)!,
    page.querySelector<HTMLButtonElement>('[data-slot="activity-expired-link"]')!
  ];
  await openBreakdownTab(page, "agents");
  const agentLink = page.querySelector<HTMLButtonElement>('[data-agent-row="managers"] button[data-nav-to]')!;
  for (const link of [...dailyAndExpired, agentLink]) {
    const params = new URL(link.dataset.navTo!, "http://x").searchParams;
    expect(params.get("tab")).toBe("logs");
    expect(params.has("provider")).toBe(true);
    expect(params.get("provider")).toBe("");
    expect(params.get("model")).toBe("claude-opus-5-5");
  }
});

test("Input sort ranks models strictly by inputTokens, not input + output", async () => {
  const highOutputLowInput: ActivityGroupDto = {
    ...GROUPS[0]!,
    key: "p / high-out",
    label: "p / high-out",
    provider: "p",
    model: "high-out",
    inputTokens: 1_000,
    outputTokens: 10_000
  };
  const highInputLowOutput: ActivityGroupDto = {
    ...GROUPS[1]!,
    key: "p / high-in",
    label: "p / high-in",
    provider: "p",
    model: "high-in",
    inputTokens: 2_000,
    outputTokens: 10
  };
  const page = await render(summary(LEDGER, {}, { groups: [highOutputLowInput, highInputLowOutput] }));
  const keys = () => [...page.querySelectorAll("[data-model-row]")].map((r) => r.getAttribute("data-model-row"));
  expect(keys()).toEqual(["p / high-in", "p / high-out"]);
});

test("picking an included-only day in a mixed window keeps chart hover tooltips showing paid days' spend and expired extra", async () => {
  const mixedWindow = summary(LEDGER);
  const includedDay = summary(
    {
      days: [{ date: utcDay(0), spendMicros: 0, expiredExtraMicros: 0, expiredCalls: 0, expiredRewrittenTokens: 0 }],
      agents: [{ role: "workers", calls: 10, inputTokens: 100_000, outputTokens: 2_000, spendMicros: 0, expiredExtraMicros: 0, expiredCalls: 0, money: "included" }]
    },
    { micros: 0, estimated: false, pricedCalls: 0, includedCalls: 10 },
    { day: utcDay(0), dates: [utcDay(0)], daily: [{ date: utcDay(0), calls: 10, failed: 0, inputTokens: 100_000, outputTokens: 2_000, cacheReadTokens: 80_000, p50Ms: 500, p95Ms: 800 }] }
  );
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={[`/activity?days=7&day=${utcDay(0)}`]}>
      <OverviewTab data={mixedWindow} loading={false} day={utcDay(0)} windowDays={7} dayData={includedDay} />
    </MemoryRouter>
  );
  // KPI strip shows the picked day's Included spend.
  const spendTile = [...host.querySelectorAll('[data-slot="activity-total"]')].find((el) => el.children[1]?.textContent === "spend")!;
  expect(spendTile.firstElementChild?.textContent).toBe("Included");
  // Hovering the paid day on the chart shows its real spend and expired extra.
  const paidBar = host.querySelector<HTMLElement>(`[data-usage-day="${utcDay(-1)}"]`)!;
  await act(async () => { paidBar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  const card = host.querySelector(`[data-usage-card="${utcDay(-1)}"]`)!;
  expect(card !== null).toBe(true);
  expect(card.textContent).toContain("~$600.00");
  expect(card.textContent).toContain("~$200.00 · 210");
  expect(card.textContent).not.toContain("Included");
});

test("single-model mode replaces Models tab with Daily usage (newest first) linking each day to Logs", async () => {
  const filter = { provider: "anthropic", model: "claude-opus-5-5" };
  const page = await render(summary(LEDGER, {}, { filter }), { modelFilter: filter });

  expect(sectionTitles(page)).toEqual(["claude-opus-5-5"]);
  expect(breakdownTabLabels(page)).toEqual(["Daily usage", "By agent"]);
  const dayRows = [...page.querySelectorAll("[data-daily-row]")].map((r) => r.getAttribute("data-daily-row"));
  expect(dayRows).toEqual([utcDay(0), utcDay(-1)]);

  const firstLink = page.querySelector<HTMLButtonElement>(`[data-daily-row="${utcDay(0)}"] button[data-nav-to]`)!;
  const params = new URL(firstLink.dataset.navTo!, "http://x").searchParams;
  expect([params.get("tab"), params.get("provider"), params.get("model"), params.get("day"), params.get("days")]).toEqual([
    "logs", "anthropic", "claude-opus-5-5", utcDay(0), "7"
  ]);
});

test("By agent tab shows Tokens (in · out), Spend, amber Expired, and links to agent logs", async () => {
  const page = await render(summary(LEDGER));
  await openBreakdownTab(page, "agents");
  const managersRow = page.querySelector('[data-agent-row="managers"]')!;
  expect(managersRow.textContent).toContain("Managers");
  expect(managersRow.textContent).toContain("11.5M");
  expect(managersRow.textContent).toContain("11.0M in · 500.0k out");
  expect(managersRow.textContent).toContain("~$506.00");
  expect(managersRow.textContent).toContain("~$301.00");
  const href = managersRow.querySelector<HTMLButtonElement>("button[data-nav-to]")!.dataset.navTo!;
  expect(new URL(href, "http://x").searchParams.get("agent")).toBe("managers");
});

test("Models tab defaults to Top 10 when more than 10 models exist, summarizes tail, expands/collapses, and re-sorts across all models", async () => {
  const manyGroups: ActivityGroupDto[] = Array.from({ length: 13 }, (_, index) => ({
    ...GROUPS[0]!,
    key: `provider-1 / model-${String(index + 1).padStart(2, "0")}`,
    label: `provider-1 / model-${String(index + 1).padStart(2, "0")}`,
    provider: "provider-1",
    model: `model-${String(index + 1).padStart(2, "0")}`,
    inputTokens: (13 - index) * 100_000,
    outputTokens: 10_000,
    cacheReadTokens: 0,
    calls: 10,
    // Give the last-by-input model the highest spend so sorting by Spend proves sorting runs before slicing.
    spendMicros: index === 12 ? 99_000_000 : (13 - index) * 1_000_000,
    spendEstimated: false,
    pricedCalls: 10,
    unpricedCalls: 0,
    includedCalls: 0
  }));
  const page = await render(summary(LEDGER, {}, { groups: manyGroups }));
  const rowKeys = () => [...page.querySelectorAll("[data-model-row]")].map((r) => r.getAttribute("data-model-row"));
  expect(rowKeys()).toHaveLength(10);

  const toggle = () => page.querySelector<HTMLButtonElement>('[data-slot="activity-models-tail-toggle"]')!;
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(toggle().textContent).toContain("Show 3 more models");
  // Tail is models 11 (300k, $3, 10 calls), 12 (200k, $2, 10 calls), 13 (100k, $99, 10 calls) => 600.0k in · $104.00 · 30 calls.
  expect(page.querySelector('[data-slot="activity-models-tail-summary"]')!.textContent).toBe("600.0k in · $104.00 · 30 calls");

  // Sorting by Spend re-ranks all 13 models first so model-13 ($99) jumps to #1 in the Top 10.
  const spendSort = page.querySelector<HTMLButtonElement>('[data-sort="spend"]')!;
  await act(async () => { spendSort.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(rowKeys()).toHaveLength(10);
  expect(rowKeys()[0]).toBe("provider-1 / model-13");

  // Expanding reveals all 13 rows; collapsing returns to Top 10.
  await act(async () => { toggle().dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(toggle().textContent).toContain("Show fewer models");
  expect(rowKeys()).toHaveLength(13);

  await act(async () => { toggle().dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(rowKeys()).toHaveLength(10);
});

test("unpriced and pending-only models preserve pricing status in chart tooltips and Daily usage rows instead of $0.0000", async () => {
  const filter = { provider: "custom", model: "local-unpriced-model" };
  const unpricedData = summary(
    {
      days: [
        { date: utcDay(-1), spendMicros: 0, expiredExtraMicros: 0, expiredCalls: 0, expiredRewrittenTokens: 0 },
        { date: utcDay(0), spendMicros: 0, expiredExtraMicros: 0, expiredCalls: 0, expiredRewrittenTokens: 0 }
      ],
      agents: [{ role: "workers", calls: 900, inputTokens: 20_000_000, outputTokens: 1_000_000, spendMicros: 0, expiredExtraMicros: 0, expiredCalls: 0, money: "unpriced" }]
    },
    { micros: 0, estimated: false, pricedCalls: 0, unpricedCalls: 900, includedCalls: 0, pendingCalls: 0 },
    { filter }
  );
  const unpricedPage = await render(unpricedData, { modelFilter: filter });
  const unpricedRow = unpricedPage.querySelector(`[data-daily-row="${utcDay(0)}"]`)!;
  expect(unpricedRow.textContent).toContain("Unpriced");
  expect(unpricedRow.textContent).not.toContain("$0.0000");

  const bar = unpricedPage.querySelector<HTMLElement>(`[data-usage-day="${utcDay(0)}"]`)!;
  await act(async () => { bar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  const card = unpricedPage.querySelector(`[data-usage-card="${utcDay(0)}"]`)!;
  expect(card.textContent).toContain("Unpriced");
  expect(card.textContent).not.toContain("$0.0000");

  const pendingData = summary(
    {
      days: [{ date: utcDay(0), spendMicros: 0, expiredExtraMicros: 0, expiredCalls: 0, expiredRewrittenTokens: 0 }],
      agents: [{ role: "workers", calls: 500, inputTokens: 12_000_000, outputTokens: 600_000, spendMicros: 0, expiredExtraMicros: 0, expiredCalls: 0, money: "none" }]
    },
    { micros: 0, estimated: false, pricedCalls: 0, unpricedCalls: 0, includedCalls: 0, pendingCalls: 500 },
    { filter }
  );
  const pendingPage = await render(pendingData, { modelFilter: filter });
  const pendingBar = pendingPage.querySelector<HTMLElement>(`[data-usage-day="${utcDay(0)}"]`)!;
  await act(async () => { pendingBar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  const pendingCard = pendingPage.querySelector(`[data-usage-card="${utcDay(0)}"]`)!;
  expect(pendingCard.textContent).toContain("Spend—");
  expect(pendingCard.textContent).not.toContain("$0.0000");
});

test("switching away from an empty model keeps the stale empty scope label and marks pending until the new summary arrives", async () => {
  const emptyModelData = summary(
    {},
    { micros: 0, estimated: false, pricedCalls: 0, unpricedCalls: 0, includedCalls: 0, pendingCalls: 0 },
    {
      filter: { provider: "gw", model: "empty-model" },
      daily: [{ date: utcDay(0), calls: 0, failed: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, p50Ms: 0, p95Ms: 0 }],
      dates: [utcDay(0)],
      groups: []
    }
  );
  // Request has switched to All models (modelFilter = null), while `data` is still empty-model's response.
  const page = await render(emptyModelData, { modelFilter: null });
  expect(page.querySelector('[data-slot="activity-model-pending"]') !== null).toBe(true);
  expect(sectionTitles(page)).toEqual(["gw / empty-model"]);
  expect(page.textContent).toContain("No LLM calls for this model");
  expect(page.textContent).not.toContain("No LLM calls in this window.");
});

test("paused cache seals show as a quiet amber banner only when present, and match both connection and model", async () => {
  const future = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
  const pauses = [
    { connection: "gw-a", model: "claude-opus-5-5", failure: "short_write" as const, nextTryAt: future },
    { connection: "gw-a", model: "claude-sonnet-5-5", failure: "errors" as const, nextTryAt: future }
  ];
  const allPage = await render(summary(LEDGER, {}, { cacheSeal: { paused: pauses } }));
  expect(allPage.querySelectorAll('[data-slot="cache-seal-paused"]').length).toBe(2);

  // Matching connection + model displays the banner.
  const pausedFilter = { provider: "gw-a", model: "claude-opus-5-5" };
  const pausedPage = await render(
    summary(LEDGER, {}, { filter: pausedFilter, cacheSeal: { paused: pauses } }),
    { modelFilter: pausedFilter }
  );
  const notes = [...pausedPage.querySelectorAll('[data-slot="cache-seal-paused"]')].map((n) => n.textContent);
  expect(notes.length).toBe(1);
  expect(notes[0]).toContain("claude-opus-5-5");

  // Same model on a different connection does not inherit gw-a's pause.
  const otherConnFilter = { provider: "gw-b", model: "claude-opus-5-5" };
  const otherConnPage = await render(
    summary(LEDGER, {}, { filter: otherConnFilter, cacheSeal: { paused: pauses } }),
    { modelFilter: otherConnFilter }
  );
  expect(otherConnPage.querySelectorAll('[data-slot="cache-seal-paused"]').length).toBe(0);
});

test("ledger copy helpers format roles, wakes, verdicts, and seal pause notes", () => {
  expect(roleLabel("personal_agent")).toBe("Personal agent");
  expect(roleLabel("purpose:custom_task")).toBe("custom_task");
  expect(wakeLabel("worker_checks")).toBe("Worker checks");
  expect(whoList(["personal_agent", "managers", "workers"])).toBe("Personal agent, managers, workers");
  expect(verdictDescription("not_reused", "gpt")).toContain("GPT");
  const now = Date.parse("2026-11-30T10:00:00.000Z");
  const soon = "2026-11-30T12:30:00.000Z";
  expect(cacheSealPauseNote({ model: "m", failure: "output", nextTryAt: soon, outputTokens: 12 }, now))
    .toContain(`until ${formatClockMinutes(soon)}`);
  expect(cacheSealPauseNote({ model: "m", failure: "errors", nextTryAt: "2026-11-30T09:00:00.000Z" }, now))
    .toContain("retrying with its next seal");
});
