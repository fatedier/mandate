import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, StrictMode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import type { ActivitySummaryResponse } from "@shared/api-contracts";
import { ActivityPage } from "@/routes/activity/ActivityPage";
import { resetActivityLogCache } from "@/routes/activity/useActivityData";
import { activitySummaryCache } from "@/routes/activity/useActivitySummary";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider, PaneHeaderTitleSlot } from "@/shell/pane-header-slots";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settleRounds, settleUntil } from "../helpers/mount.js";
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
  callsResponder?: (params: URLSearchParams) => Record<string, unknown>,
  withTitleSlot = false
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
        {withTitleSlot && <PaneHeaderTitleSlot />}
        <PaneHeaderActionsSlot />
        <ActivityPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  const { host } = await mountAsync(strict ? <StrictMode>{tree}</StrictMode> : tree);
  await settleUntil(
    () =>
      host.querySelector('[data-slot="skeleton"]') === null &&
      (entry.includes("tab=logs")
        ? host.querySelector("#activity-panel-logs header") !== null
        : host.querySelector("[data-model-row]") !== null),
    "activity tab mounted"
  );
  await settleRounds(2);
  return host;
}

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
  await settleUntil(
    () => callRequests().length > 0 && page.querySelector('[data-filter-pill="model"]') !== null,
    "logs tab mounted and fetched"
  );

  const callsReq = callRequests().at(-1)!;
  const callsParams = new URL(callsReq, "http://x").searchParams;
  expect(callsParams.has("provider")).toBe(true);
  expect(callsParams.get("provider")).toBe("");
  expect(callsParams.get("model")).toBe(sharedModel);
  expect(page.querySelector('[data-filter-pill="model"]')?.textContent).toContain(`${sharedModel} (no connection)`);
});

const logHeader = (page: HTMLElement) => page.querySelector("#activity-panel-logs header")?.textContent ?? "";

async function clickPreset(page: HTMLElement, label: string): Promise<void> {
  const chip = [...page.querySelectorAll("[data-log-preset]")].find((node) => node.textContent === label) as HTMLElement | undefined;
  // Radix Select syncs its hidden <select> with `new Event("change")` when the
  // Status filter updates in place while FilterBar stays mounted; happy-dom
  // requires window.Event rather than Bun's global Event.
  const native = globalThis.Event;
  globalThis.Event = window.Event as unknown as typeof Event;
  try {
    await act(async () => {
      chip?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    await settleRounds(2);
  } finally {
    globalThis.Event = native;
  }
}

test("period views ask for the page's window and say so", async () => {
  const page = await renderPage(SUMMARY, "/activity?tab=logs&view=expired&days=7");
  expect(callRequests().at(-1) ?? "").toContain("view=expired");
  expect(callRequests().at(-1) ?? "").toContain("days=7");
  expect(logHeader(page)).toContain("Cache expired · last 7 days · 542 calls");
  expect(logHeader(page)).toContain("~$465.00 paid on top of a cache read");
  await clickPreset(page, "Slow");
  expect(callRequests().at(-1) ?? "").toContain("view=slow");
  expect(callRequests().at(-1) ?? "").not.toContain("days=");
  expect(page.querySelector('[data-slot="logs-period-bar"]') === null).toBe(true);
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
    "Cache expiry is only tracked for Anthropic-protocol calls (current filter: openai-compatible)."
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

test("desktop portals Activity tabs into PaneHeaderTitleSlot and omits empty tab bar on Logs; phone keeps body PillTabs", async () => {
  const desktop = await renderPage(SUMMARY, "/activity", false, undefined, true);
  const headerTabs = desktop.querySelector('[data-slot="pane-title"] [role="tablist"][aria-label="Activity views"]');
  expect(headerTabs !== null).toBe(true);
  expect(desktop.querySelector('[data-slot="page-column"] [role="tablist"][aria-label="Activity views"]') === null).toBe(true);
  expect(desktop.querySelector('[data-slot="activity-model-scope"]') !== null).toBe(true);

  const logsTab = headerTabs!.querySelector<HTMLButtonElement>("#activity-tab-logs")!;
  await act(async () => { logsTab.click(); });
  await settleRounds(2);
  expect(logsTab.getAttribute("aria-selected")).toBe("true");
  expect(desktop.querySelector('[data-slot="activity-model-scope"]') === null).toBe(true);

  runCleanups();
  onCleanup(fakePhoneWidth());
  const mobile = await renderPage(SUMMARY, "/activity", false, undefined, true);
  expect(mobile.querySelector('[data-slot="pane-title"] [role="tablist"]') === null).toBe(true);
  expect(mobile.querySelector('[data-slot="page-column"] [role="tablist"][aria-label="Activity views"]') !== null).toBe(true);
});
