import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, StrictMode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import type { ActivitySummaryResponse } from "@shared/api-contracts";
import { ActivityPage } from "@/routes/activity/ActivityPage";
import { resetActivityLogCache } from "@/routes/activity/useActivityData";
import { activitySummaryCache } from "@/routes/activity/useActivitySummary";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settleRounds } from "../helpers/mount.js";
import { emptyLedger } from "../helpers/activity-ledger.js";

const SUMMARY: ActivitySummaryResponse = {
  days: 30,
  models: [
    { key: "openai-compatible / gpt-5.6-sol", provider: "openai-compatible", model: "gpt-5.6-sol", calls: 120, inputTokens: 90_000, outputTokens: 3_000 },
    { key: "codex / gpt-5.5", provider: "codex", model: "gpt-5.5", calls: 60, inputTokens: 10_000, outputTokens: 2_000 }
  ],
  ledger: emptyLedger({
    days: [
      { date: "2026-08-01", spendMicros: 4_000_000, expiredExtraMicros: 500_000, expiredCalls: 2, expiredRewrittenTokens: 20_000 },
      { date: "2026-08-03", spendMicros: 1_000_000, expiredExtraMicros: 0, expiredCalls: 0, expiredRewrittenTokens: 0 }
    ],
    agents: [
      { role: "managers", calls: 120, inputTokens: 90_000, outputTokens: 3_000, spendMicros: 5_000_000, expiredExtraMicros: 500_000, expiredCalls: 2, money: "spend" }
    ]
  }),
  spend: { micros: 5_000_000, reportedMicros: 0, estimated: true, pricedCalls: 120, unpricedCalls: 0, includedCalls: 60, pendingCalls: 0 },
  daily: [
    { date: "2026-08-01", calls: 120, failed: 4, inputTokens: 90_000, outputTokens: 3_000, cacheReadTokens: 81_000, p50Ms: 800, p95Ms: 4000 },
    { date: "2026-08-03", calls: 60, failed: 0, inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 9_000, p50Ms: 700, p95Ms: 3000 }
  ],
  dates: ["2026-08-01", "2026-08-02", "2026-08-03"],
  group: "model",
  groups: [
    {
      key: "openai-compatible / gpt-5.6-sol",
      label: "openai-compatible / gpt-5.6-sol",
      provider: "openai-compatible",
      model: "gpt-5.6-sol",
      calls: 120,
      failed: 4,
      p50Ms: 900,
      ttftP95Ms: 400,
      tokensPerSecondP50: 55.2,
      inputTokens: 90_000,
      outputTokens: 3_000,
      cacheReadTokens: 81_000,
      reasons: [{ reason: "Not Found", calls: 4 }],
      spendMicros: 5_000_000,
      spendEstimated: true,
      pricedCalls: 120,
      unpricedCalls: 0,
      includedCalls: 0
    },
    {
      key: "codex / gpt-5.5",
      label: "codex / gpt-5.5",
      provider: "codex",
      model: "gpt-5.5",
      calls: 60,
      failed: 0,
      p50Ms: 700,
      ttftP95Ms: null,
      tokensPerSecondP50: 82.0,
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 9_000,
      reasons: [],
      spendMicros: 0,
      spendEstimated: false,
      pricedCalls: 0,
      unpricedCalls: 0,
      includedCalls: 60
    }
  ]
};

const CREATED_AT = new Date(Date.now() - 17.5 * 60_000).toISOString();

const CALLS = [
  {
    id: "llm_a",
    purpose: "memory_dream",
    scopeType: "memory",
    scopeId: "dream-1",
    provider: "openai-compatible",
    providerName: "openai-compatible",
    model: "codex/gpt-5.6-sol",
    baseURL: null,
    apiMode: null,
    metadata: null,
    inputTokens: 50_284,
    outputTokens: 284,
    totalTokens: 50_568,
    reasoningTokens: null,
    cacheReadTokens: 40_913,
    cacheWriteTokens: null,
    status: "failed",
    error: {
      name: "AI_TypeValidationError",
      message: 'Type validation failed: Value: {"error":{"message":"Our servers are currently overloaded.","code":500}}'
    },
    startedAt: CREATED_AT,
    finishedAt: new Date(Date.parse(CREATED_AT) + 17_850).toISOString(),
    latencyMs: 17_850,
    ttftMs: null,
    createdAt: CREATED_AT,
    updatedAt: new Date(Date.parse(CREATED_AT) + 17_850).toISOString(),
    cost: null
  }
];

let currentSearch = "";
let requestedUrls: string[] = [];

beforeEach(() => {
  activitySummaryCache.clear();
  resetActivityLogCache();
  currentSearch = "";
  requestedUrls = [];
});

afterEach(() => {
  runCleanups();
  activitySummaryCache.clear();
  resetActivityLogCache();
});

function LocationProbe() {
  currentSearch = useLocation().search;
  return null;
}

const callRequests = () => requestedUrls.filter((url) => url.includes("/api/activity/calls"));

async function renderPage(
  summary: ActivitySummaryResponse = SUMMARY,
  entry = "/activity",
  strict = false,
  callsResponder?: (params: URLSearchParams) => Record<string, unknown>
): Promise<HTMLElement> {
  mockFetch(({ url }) => {
    requestedUrls.push(url);
    if (url.includes("/api/activity/summary")) {
      const params = new URL(url, "http://x").searchParams;
      const days = Number(params.get("days")) || 30;
      const model = params.get("model");
      const provider = params.get("provider");
      return jsonResponse({
        ...summary,
        days,
        ...(model ? { filter: { provider, model } } : {})
      });
    }
    if (url.includes("/api/activity/filter-options")) {
      return jsonResponse({ models: [{ provider: "codex", model: "gpt-5.5" }], purposes: ["memory_dream"] });
    }
    if (url.includes("/api/activity/calls")) {
      const params = new URL(url, "http://x").searchParams;
      if (callsResponder) return jsonResponse(callsResponder(params));
      const view = params.get("view");
      const agent = params.get("agent");
      const totals = view === "expired"
        ? { calls: 542, extraMicros: 465_000_000 }
        : agent
          ? { calls: 86, extraMicros: null }
          : undefined;
      return jsonResponse({ calls: CALLS, ...(totals ? { totals } : {}) });
    }
    return jsonResponse({ ok: true });
  });

  const tree = (
    <MemoryRouter initialEntries={[entry]}>
      <LocationProbe />
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <ActivityPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  const { host } = await mountAsync(strict ? <StrictMode>{tree}</StrictMode> : tree);
  await settleRounds(3);
  return host;
}

test("header holds 7d/30d/90d window group and refresh; tabs are Overview and Logs only", async () => {
  const page = await renderPage();
  const slot = page.querySelector('[data-slot="pane-actions"]')!;
  expect(slot !== null).toBe(true);
  const group = slot.querySelector('[data-slot="activity-window"]')!;
  expect(group !== null).toBe(true);
  const opts = [...group.querySelectorAll("button")];
  expect(opts.map((b) => b.textContent?.trim())).toEqual(["7d", "30d", "90d"]);
  expect(opts.filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent?.trim())).toEqual(["30d"]);
  expect(slot.querySelectorAll('button[aria-label="Refresh"]').length).toBe(1);

  const tabs = page.querySelector('[data-slot="page-tabs"]')!;
  expect([...tabs.querySelectorAll('[role="tab"]')].map((t) => t.id)).toEqual([
    "activity-tab-overview",
    "activity-tab-logs"
  ]);
});

test("stale ?tab=breakdown URL falls back to Overview", async () => {
  const page = await renderPage(SUMMARY, "/activity?tab=breakdown");
  expect(page.querySelector("#activity-panel-overview") !== null).toBe(true);
  expect(page.querySelector('[data-slot="activity-models-table"]') !== null).toBe(true);
});

test("choosing 7d or 90d updates the url and refetches; 30d omits the days param", async () => {
  const page = await renderPage(SUMMARY, "/activity");
  const before = requestedUrls.length;
  await act(async () => {
    [...page.querySelectorAll("button")].find((node) => node.textContent === "90d")!.click();
  });
  await settleRounds(2);
  expect(new URLSearchParams(currentSearch).get("days")).toBe("90");
  expect(requestedUrls.slice(before).some((url) => url.includes("days=90"))).toBe(true);

  await act(async () => {
    [...page.querySelectorAll("button")].find((node) => node.textContent === "30d")!.click();
  });
  await settleRounds(2);
  expect(new URLSearchParams(currentSearch).get("days")).toBeNull();
});

test("unsupported days param falls back to default 30d", async () => {
  await renderPage(SUMMARY, "/activity?days=53");
  expect(requestedUrls.some((url) => url.includes("days=30"))).toBe(true);
  expect(requestedUrls.some((url) => url.includes("days=53"))).toBe(false);
});

test("clicking a model row selects it globally, fetches model-filtered summary, and shows reset + View logs", async () => {
  const page = await renderPage(SUMMARY, "/activity");
  const before = requestedUrls.length;
  const row = page.querySelector<HTMLElement>('[data-model-row="codex / gpt-5.5"]')!;
  await act(async () => {
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settleRounds(2);

  const params = new URLSearchParams(currentSearch);
  expect([params.get("provider"), params.get("model")]).toEqual(["codex", "gpt-5.5"]);
  expect(requestedUrls.slice(before).some((u) => u.includes("provider=codex") && u.includes("model=gpt-5.5"))).toBe(true);
  expect(page.querySelector('[data-slot="activity-all-models-btn"]') !== null).toBe(true);
  expect(page.querySelector('[data-slot="activity-model-daily-table"]') !== null).toBe(true);

  const viewLogs = page.querySelector<HTMLButtonElement>('[data-slot="activity-view-model-logs"]')!;
  const logParams = new URL(viewLogs.dataset.navTo!, "http://x").searchParams;
  expect([logParams.get("tab"), logParams.get("provider"), logParams.get("model")]).toEqual(["logs", "codex", "gpt-5.5"]);

  // Reset back to All models.
  await act(async () => {
    page.querySelector<HTMLButtonElement>('[data-slot="activity-all-models-btn"]')!.click();
  });
  await settleRounds(2);
  expect([new URLSearchParams(currentSearch).get("provider"), new URLSearchParams(currentSearch).get("model")]).toEqual([null, null]);
  expect(page.querySelector('[data-slot="activity-models-table"]') !== null).toBe(true);
});

test("selecting a legacy missing-provider model row preserves provider='' in URL, request, and dropdown label", async () => {
  const sharedModel = "claude-opus-5-5";
  const withLegacy: ActivitySummaryResponse = {
    ...SUMMARY,
    models: [
      { key: `anthropic / ${sharedModel}`, provider: "anthropic", model: sharedModel, calls: 500, inputTokens: 12_000_000, outputTokens: 600_000 },
      { key: `null / ${sharedModel}`, provider: null, model: sharedModel, calls: 20, inputTokens: 100_000, outputTokens: 5_000 }
    ],
    groups: [
      SUMMARY.groups[0]!,
      { ...SUMMARY.groups[0]!, key: `null / ${sharedModel}`, label: sharedModel, provider: null, model: sharedModel, calls: 20 }
    ]
  };
  const page = await renderPage(withLegacy);
  const legacyRow = page.querySelector<HTMLElement>(`[data-model-row="null / ${sharedModel}"]`)!;
  await act(async () => { legacyRow.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
  await settleRounds(3);

  const urlParams = new URLSearchParams(currentSearch);
  expect(urlParams.has("provider")).toBe(true);
  expect(urlParams.get("provider")).toBe("");
  expect(urlParams.get("model")).toBe(sharedModel);

  const lastSummary = requestedUrls.filter((u) => u.includes("/api/activity/summary")).at(-1)!;
  const reqParams = new URL(lastSummary, "http://x").searchParams;
  expect(reqParams.has("provider")).toBe(true);
  expect(reqParams.get("provider")).toBe("");
  expect(reqParams.get("model")).toBe(sharedModel);

  const trigger = page.querySelector<HTMLElement>('[aria-label="Filter by model"]')!;
  expect(trigger.textContent).toContain(`${sharedModel} (no connection)`);

  // Clicking View logs preserves provider="" into the Logs URL, API request, and chip.
  const viewLogs = page.querySelector<HTMLAnchorElement>('[data-slot="activity-view-model-logs"]')!;
  await act(async () => { viewLogs.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
  await settleRounds(3);

  const callsReq = callRequests().at(-1)!;
  const callsParams = new URL(callsReq, "http://x").searchParams;
  expect(callsParams.has("provider")).toBe(true);
  expect(callsParams.get("provider")).toBe("");
  expect(callsParams.get("model")).toBe(sharedModel);
  expect(page.textContent).toContain(`model: (no connection) / ${sharedModel}`);
});

test("Logs daily drill-down sends explicit rolling window days while standalone ?day= queries the full day", async () => {
  const day = SUMMARY.dates.at(-1)!;
  await renderPage(SUMMARY, `/activity?tab=logs&days=7&day=${day}&provider=anthropic&model=claude-opus-5-5`);
  const boundedParams = new URL(callRequests().at(-1)!, "http://x").searchParams;
  expect([boundedParams.get("days"), boundedParams.get("day"), boundedParams.get("provider"), boundedParams.get("model")]).toEqual([
    "7", day, "anthropic", "claude-opus-5-5"
  ]);

  // Standalone link without `days=` must not inject the default 30-day window cutoff.
  await renderPage(SUMMARY, "/activity?tab=logs&day=2026-10-01");
  const standaloneParams = new URL(callRequests().at(-1)!, "http://x").searchParams;
  expect(standaloneParams.get("day")).toBe("2026-10-01");
  expect(standaloneParams.has("days")).toBe(false);
});

test("Overview survives a trip through Logs and back without refetching a fresh summary", async () => {
  const page = await renderPage(SUMMARY, "/activity?days=7");
  const before = requestedUrls.length;
  await act(async () => {
    [...page.querySelectorAll<HTMLElement>('[role="tab"]')].find((n) => n.textContent === "Logs")!.click();
  });
  await settleRounds(2);
  await act(async () => {
    [...page.querySelectorAll<HTMLElement>('[role="tab"]')].find((n) => n.textContent === "Overview")!.click();
  });
  await settleRounds(2);
  expect(requestedUrls.slice(before).filter((url) => url.includes("/summary"))).toStrictEqual([]);
  expect(new URLSearchParams(currentSearch).get("days")).toBe("7");
});

test("StrictMode mount resolves cleanly and leaves Refresh enabled", async () => {
  const page = await renderPage(SUMMARY, "/activity", true);
  expect(page.querySelector('[data-slot="activity-models-table"]') !== null).toBe(true);
  const refresh = page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
  expect(refresh.disabled).toBe(false);
});

const logHeader = (page: HTMLElement) => page.querySelector("#activity-panel-logs header")?.firstElementChild?.textContent ?? "";

async function clickPreset(page: HTMLElement, label: string): Promise<void> {
  const chip = [...page.querySelectorAll("[data-log-preset]")].find((node) => node.textContent === label) as HTMLElement | undefined;
  await act(async () => {
    chip?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await settleRounds(2);
}

test("Logs presets set the view and keep the other filters", async () => {
  const page = await renderPage(SUMMARY, "/activity?tab=logs&purpose=agent_wake_step");
  expect([...page.querySelectorAll("[data-log-preset]")].map((n) => n.textContent)).toEqual([
    "All", "Failed", "Slow", "Cache expired", "No cache read", "Timers", "Held back"
  ]);
  await clickPreset(page, "Slow");
  let params = new URLSearchParams(currentSearch);
  expect([params.get("view"), params.get("purpose")]).toEqual(["slow", "agent_wake_step"]);
  await clickPreset(page, "No cache read");
  params = new URLSearchParams(currentSearch);
  expect([params.get("view"), params.get("purpose")]).toEqual(["no_cache_read", "agent_wake_step"]);
  expect(callRequests().at(-1) ?? "").toContain("view=no_cache_read");
  expect(callRequests().at(-1) ?? "").not.toContain("days=");
  expect([...page.querySelectorAll('[data-log-preset][aria-pressed="true"]')].map((n) => n.textContent)).toEqual(["No cache read"]);
  await clickPreset(page, "Failed");
  params = new URLSearchParams(currentSearch);
  expect([params.get("view"), params.get("status")]).toEqual([null, "failed"]);
  expect([...page.querySelectorAll('[data-log-preset][aria-pressed="true"]')].map((n) => n.textContent)).toEqual(["Failed"]);
  await clickPreset(page, "All");
  params = new URLSearchParams(currentSearch);
  expect([params.get("view"), params.get("status"), params.get("purpose")]).toEqual([null, null, "agent_wake_step"]);
});

test("Held back asks for the tool-call review's calls that held one back", async () => {
  const page = await renderPage(SUMMARY, "/activity?tab=logs");
  await clickPreset(page, "Held back");
  expect(new URLSearchParams(currentSearch).get("view")).toBe("held");
  expect(callRequests().at(-1) ?? "").toContain("view=held");
  expect([...page.querySelectorAll('[data-log-preset][aria-pressed="true"]')].map((n) => n.textContent)).toEqual(["Held back"]);
});

test("period views ask for the page's window and say so", async () => {
  const page = await renderPage(SUMMARY, "/activity?tab=logs&view=expired&days=7");
  expect(callRequests().at(-1) ?? "").toContain("view=expired");
  expect(callRequests().at(-1) ?? "").toContain("days=7");
  expect(logHeader(page)).toContain("Cache expired · last 7 days · 542 calls");
  expect(logHeader(page)).toContain("~$465.00 paid on top of a cache read");
  await clickPreset(page, "Slow");
  expect(callRequests().at(-1) ?? "").toContain("view=slow");
  expect(callRequests().at(-1) ?? "").not.toContain("days=");
  expect(logHeader(page)).toContain("Recent calls");
});

test("an agent filter shows as a chip that can be removed", async () => {
  const page = await renderPage(SUMMARY, "/activity?tab=logs&agent=managers");
  expect(callRequests().at(-1) ?? "").toContain("agent=managers");
  expect(callRequests().at(-1) ?? "").toContain("days=30");
  expect(logHeader(page)).toContain("Managers · last 30 days · 86 calls");
  const chip = [...page.querySelectorAll("button")].find((n) => n.textContent?.includes("agent: Managers")) as HTMLElement | undefined;
  expect(chip !== undefined).toBe(true);
  await act(async () => {
    chip?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await settleRounds(2);
  expect(new URLSearchParams(currentSearch).get("agent")).toBeNull();
});

test("Cache expired explains untracked protocols and jumps to No cache read preserving filters", async () => {
  const page = await renderPage(
    SUMMARY,
    "/activity?tab=logs&view=expired&provider=gateway&model=openai%2Fgpt-test",
    false,
    (params) => {
      if (params.get("view") === "expired") {
        return { calls: [], cacheExpiryUnavailable: { protocols: ["openai-compatible"] } };
      }
      return { calls: CALLS };
    }
  );
  const header = logHeader(page);
  expect(header).toContain("Cache expired · last 30 days · Not tracked");
  expect(header).not.toContain("0 calls");
  expect(header).not.toContain("paid on top");
  expect(header).not.toContain("$0");

  const empty = page.querySelector('[data-slot="cache-expiry-unavailable"]')!;
  expect(empty !== null).toBe(true);
  expect(empty.textContent).toContain(
    "Cache expiry is only tracked for Anthropic-protocol calls, which have a fixed cache lifetime. Calls in this filter use openai-compatible, so expiry cannot be determined."
  );

  const action = empty.querySelector("button")!;
  expect(action.textContent?.trim()).toBe("Show calls with no cache read");
  await act(async () => {
    action.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await settleRounds(2);

  const params = new URLSearchParams(currentSearch);
  expect([params.get("view"), params.get("provider"), params.get("model")]).toEqual([
    "no_cache_read", "gateway", "openai/gpt-test"
  ]);
  const lastReq = new URL(callRequests().at(-1)!, "http://x").searchParams;
  expect([lastReq.get("view"), lastReq.get("provider"), lastReq.get("model")]).toEqual([
    "no_cache_read", "gateway", "openai/gpt-test"
  ]);
  expect(page.querySelector('[data-slot="cache-expiry-unavailable"]') === null).toBe(true);
});

test("Cache expired keeps 0 calls and No matching calls when expiry is tracked", async () => {
  const page = await renderPage(
    SUMMARY,
    "/activity?tab=logs&view=expired&provider=anthropic&model=claude-test",
    false,
    () => ({ calls: [], totals: { calls: 0, extraMicros: 0 } })
  );
  const header = logHeader(page);
  expect(header).toContain("Cache expired · last 30 days · 0 calls");
  expect(header).toContain("paid on top of a cache read");
  expect(header).not.toContain("Not tracked");
  expect(page.querySelector('[data-slot="cache-expiry-unavailable"]') === null).toBe(true);
  expect(page.textContent).toContain("No matching calls.");
});
