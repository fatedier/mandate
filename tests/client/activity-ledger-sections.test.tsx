import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { ActivityGroupDto, ActivityLedgerDto, ActivitySummaryResponse } from "@shared/api-contracts";
import { OverviewTab } from "@/routes/activity/overview/OverviewTab";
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

async function openBreakdownTab(page: HTMLElement, id: "primary" | "agents") {
  const tab = page.querySelector<HTMLButtonElement>(`#activity-breakdown-tab-${id}`)!;
  await act(async () => { tab.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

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

test("unreported cache and output render dashes and 'cache unreported' instead of misleading 0% / 100% fresh", async () => {
  const unreportedGroup: ActivityGroupDto = {
    ...GROUPS[1]!,
    key: "droid / custom:opus",
    label: "droid / custom:opus",
    provider: "droid",
    providerName: "droid",
    model: "custom:opus",
    calls: 79,
    failed: 1,
    inputTokens: 11_800_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheReportedInputTokens: 0,
    outputReportedCalls: 0,
    pricedCalls: 0,
    includedCalls: 79,
    spendMicros: 0
  };
  const unreportedDay = {
    date: utcDay(0),
    calls: 79,
    failed: 1,
    inputTokens: 11_800_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheReportedInputTokens: 0,
    outputReportedCalls: 0,
    p50Ms: 43_000,
    p95Ms: 60_000
  };

  // All-models view: model row shows "cache unreported", "—" output, "—" cache hit.
  const allPage = await render(summary(LEDGER, {}, { groups: [unreportedGroup], daily: [unreportedDay] }));
  const modelRow = allPage.querySelector<HTMLElement>('[data-model-row="droid / custom:opus"]')!;
  expect(modelRow.textContent).toContain("11.8M");
  expect(modelRow.textContent).toContain("cache unreported");
  expect(modelRow.textContent).not.toContain("11.8M fresh");
  const modelCells = [...modelRow.querySelectorAll("td")].map((td) => td.textContent?.trim());
  expect(modelCells[2]).toBe("—"); // Output
  expect(modelCells[3]).toBe("—"); // Cache

  // Overview totals strip also shows "cache unreported", "—" output, "—" cache hit.
  const totalsText = allPage.querySelector('[data-slot="activity-totals"]')!.textContent!;
  expect(totalsText).toContain("cache unreported");
  expect(totalsText).not.toContain("11.8M fresh");
  expect(totalsText).not.toContain("0.0%");

  // Single-model daily view: Fresh, Cache, and Output cells all show "—".
  const filter = { provider: "droid", model: "custom:opus" };
  const modelPage = await render(
    summary(LEDGER, {}, { filter, groups: [unreportedGroup], daily: [unreportedDay] }),
    { modelFilter: filter }
  );
  const dayRow = modelPage.querySelector<HTMLElement>(`[data-daily-row="${utcDay(0)}"]`)!;
  const dayCells = [...dayRow.querySelectorAll("td")].map((td) => td.textContent?.trim());
  expect(dayCells[1]).toBe("11.8M"); // Input
  expect(dayCells[2]).toBe("—"); // Fresh
  expect(dayCells[3]).toBe("—"); // Cache
  expect(dayCells[4]).toBe("—"); // Output
});
