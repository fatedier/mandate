import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { AcpProviderQuotaEntry } from "@shared/api-contracts";
import { usePausedModelsStore } from "../../src/client/routes/activity/failover/usePausedModels.js";
import { QuotasTab } from "../../src/client/routes/activity/quotas/QuotasTab.js";
import { useAcpQuotaStore } from "../../src/client/store/acp-quotas.js";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, settleUntil } from "../helpers/mount.js";

const NOW_ISO = "2026-12-14T10:00:00.000Z";

const CODEX_WORK: AcpProviderQuotaEntry = {
  providerName: "codex-work",
  status: "ok",
  groupName: "Codex",
  buckets: [
    { id: "c1-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.74, remainingPercent: 74, resetAt: "2026-12-14T12:14:00.000Z" },
    { id: "c1-7d", name: "Weekly limit", window: "weekly", remainingFraction: 0.8, remainingPercent: 80, resetAt: "2026-12-18T10:00:00.000Z" }
  ],
  fetchedAt: NOW_ISO,
  cached: false
};

const CODEX_SIDE: AcpProviderQuotaEntry = {
  providerName: "codex-side",
  status: "ok",
  groupName: "Codex",
  buckets: [
    { id: "c2-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.12, remainingPercent: 12, resetAt: "2026-12-14T11:00:00.000Z" },
    { id: "c2-7d", name: "Weekly limit", window: "weekly", remainingFraction: 0.56, remainingPercent: 56, resetAt: "2026-12-19T10:00:00.000Z" }
  ],
  fetchedAt: NOW_ISO,
  cached: false
};

const CODEX_ERR: AcpProviderQuotaEntry = {
  providerName: "codex-backup",
  status: "error",
  error: "CLI token expired",
  fetchedAt: NOW_ISO
};

const GEMINI_ONE: AcpProviderQuotaEntry = {
  providerName: "agy-main",
  status: "ok",
  groupName: "Gemini Models",
  buckets: [
    { id: "g1-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.88, remainingPercent: 88, resetAt: "2026-12-14T14:00:00.000Z" },
    { id: "g1-7d", name: "Weekly limit", window: "weekly", remainingFraction: 0.72, remainingPercent: 72, resetAt: "2026-12-17T10:00:00.000Z" }
  ],
  fetchedAt: NOW_ISO,
  cached: false
};

const CINDY_ORG: AcpProviderQuotaEntry = {
  providerId: "cindy-org",
  providerName: "Cindy Corp",
  status: "ok",
  groupName: "Cindy organization",
  buckets: [
    { id: "co-day", name: "Today", window: "daily", remainingFraction: 0.92, remainingPercent: 92, resetAt: null },
    { id: "co-mo", name: "Monthly budget", window: "monthly", remainingFraction: 0.96, remainingPercent: 96, resetAt: "2027-01-01T00:00:00.000Z" }
  ],
  balance: {
    kind: "org",
    unlimited: false,
    spend: 1200,
    maxBudget: 30000,
    currency: "CNY",
    budgetResetAt: "2027-01-01T00:00:00.000Z",
    todaySpend: 360,
    dailyLimitEnabled: true,
    orgName: "Acme Corp"
  },
  fetchedAt: NOW_ISO,
  cached: false
};

const CINDY_PERSONAL: AcpProviderQuotaEntry = {
  providerId: "cindy-p",
  providerName: "Cindy Personal",
  status: "ok",
  groupName: "Cindy",
  buckets: [],
  balance: {
    kind: "personal",
    available: "128.5",
    planCredits: "100",
    purchasedCredits: "28.5",
    promotionalCredits: "0",
    accountTier: "pro",
    observedAt: NOW_ISO
  },
  fetchedAt: NOW_ISO,
  cached: false
};

describe("Activity Quotas pool model and UI", () => {
  beforeEach(() => {
    useAcpQuotaStore.getState().reset();
    usePausedModelsStore.setState({ paused: [] });
  });

  afterEach(() => {
    runCleanups();
    useAcpQuotaStore.getState().reset();
    usePausedModelsStore.setState({ paused: [] });
  });

  test("QuotasTab renders pool summary strip, segmented bars, interactive readout, expandable account rows, and per-account refresh", async () => {
    const requestedUrls: string[] = [];
    // Seed codex-backup's last-known pool membership (as after a previously succeeded fetch).
    useAcpQuotaStore.setState({
      lastKnownGroup: { "codex-backup": { groupName: "Codex", isCindy: false } }
    });
    mockFetch((call) => {
      requestedUrls.push(call.url);
      if (call.url.includes("provider=codex-side")) {
        return jsonResponse({
          ok: true,
          providers: [
            {
              ...CODEX_SIDE,
              buckets: [
                { ...CODEX_SIDE.buckets[0]!, remainingFraction: 0.9, remainingPercent: 90 },
                CODEX_SIDE.buckets[1]!
              ]
            }
          ]
        });
      }
      return jsonResponse({ ok: true, providers: [CODEX_WORK, CODEX_SIDE, CODEX_ERR, GEMINI_ONE, CINDY_ORG, CINDY_PERSONAL] });
    });

    const m = mount(<QuotasTab />);
    await settleUntil(() => m.host.querySelectorAll('[data-slot="quota-pool-card"]').length === 3, "three pools render");

    // Compact filter bar shows All + 3 provider pools, plus alert count badge.
    const chips = [...m.host.querySelectorAll<HTMLButtonElement>('[data-slot="quota-pool-chip"]')];
    expect(chips).toHaveLength(4);
    expect(chips[0]!.textContent).toContain("All");
    expect(chips[0]!.textContent).toContain("6");
    expect(m.host.querySelector('[data-slot="quota-alert-summary"]')?.textContent).toContain("2 alerts");

    // Codex card declares @container for its account rows and renders keyboard-focusable segment buttons.
    const codexCard = m.host.querySelector<HTMLElement>('[data-pool-id="group:codex"]')!;
    expect(codexCard.className.split(/\s+/)).toContain("@container");
    expect(codexCard.querySelector('[data-slot="quota-pool-accounts"]') === null).toBe(true);
    const bar5h = codexCard.querySelector('[data-slot="quota-segmented-bar"][data-window="5h"]')!;
    const segs = [...bar5h.querySelectorAll<HTMLElement>('[data-slot="quota-segment"]')];
    expect(segs.every((s) => s.tagName === "BUTTON")).toBe(true);
    expect(segs.map((s) => `${s.dataset.provider}:${s.dataset.status}`)).toEqual([
      "codex-work:ok",
      "codex-side:ok",
      "codex-backup:error"
    ]);

    // Clicking a segment pins its readout in the card hint bar.
    act(() => {
      segs[2]!.click();
    });
    expect(codexCard.querySelector('[data-slot="quota-segment-readout"]')?.textContent).toContain("codex-backup · CLI token expired");

    // Clicking the pool filter chip isolates Codex and auto-expands its account rows.
    act(() => {
      chips[1]!.click();
    });
    expect(m.host.querySelectorAll('[data-slot="quota-pool-card"]')).toHaveLength(1);
    const rows = [...m.host.querySelectorAll('[data-slot="quota-account-row"]')];
    expect(rows).toHaveLength(3);
    expect(rows[2]!.textContent).toContain("CLI token expired");

    // Per-account refresh updates only codex-side.
    const refreshSide = m.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh codex-side quota"]')!;
    act(() => {
      refreshSide.click();
    });
    await settleUntil(
      () => requestedUrls.some((u) => u.includes("provider=codex-side") && u.includes("refresh=1")),
      "per-account refresh fired"
    );
    await settleUntil(
      () => m.host.querySelector('[data-slot="quota-account-row"][data-provider="codex-side"]')?.textContent?.includes("90%") ?? false,
      "codex-side updated"
    );

    // Return to All and verify Expand all / Collapse all toggles multi-account pools,
    // and pool-level refresh triggers refreshes for the pool's accounts.
    act(() => {
      chips[0]!.click();
    });
    expect(m.host.querySelectorAll('[data-slot="quota-pool-card"]')).toHaveLength(3);
    const toggleAll = m.host.querySelector<HTMLButtonElement>('[data-slot="quota-toggle-all"]')!;
    act(() => {
      toggleAll.click();
    });
    expect(m.host.querySelectorAll('[data-slot="quota-pool-accounts"]')).toHaveLength(2); // Codex + Cindy (Gemini is single-account)

    const poolRefresh = m.host.querySelector<HTMLButtonElement>('[data-pool-id="group:codex"] [data-slot="quota-pool-refresh"]')!;
    act(() => {
      poolRefresh.click();
    });
    await settleUntil(
      () => requestedUrls.some((u) => u.includes("provider=codex-work") && u.includes("refresh=1")),
      "pool refresh fired for codex-work"
    );
  });

  test("QuotasTab distinguishes failed initial discovery from an empty list and updates pinned readouts on refresh", async () => {
    let fail = true;
    mockFetch(() => {
      if (fail) return jsonResponse({ ok: false, error: "quota service unavailable" }, 503);
      return jsonResponse({ ok: true, providers: [CODEX_WORK, CODEX_SIDE] });
    });

    const m = mount(<QuotasTab />);
    await settleUntil(() => m.host.querySelector('[data-slot="activity-quotas-error"]') !== null, "error state renders");
    expect(m.host.querySelector('[data-slot="activity-quotas-empty"]') === null).toBe(true);
    expect(m.host.textContent).toContain("Couldn't load subscription quotas.");
    expect(m.host.textContent).toContain("quota service unavailable");

    // Retrying recovers into the pool card.
    fail = false;
    const retryBtn = m.host.querySelector<HTMLButtonElement>('[data-slot="inline-error"] button')!;
    act(() => {
      retryBtn.click();
    });
    await settleUntil(() => m.host.querySelector('[data-slot="quota-pool-card"]') !== null, "recovered after retry");

    // Pin codex-side (12%) on the 5h segmented bar, then update store to 90% and verify readout updates live.
    const sideSeg = m.host.querySelector<HTMLElement>('[data-slot="quota-segmented-bar"][data-window="5h"] [data-provider="codex-side"]')!;
    act(() => {
      sideSeg.click();
    });
    expect(m.host.querySelector('[data-slot="quota-segment-readout"]')?.textContent).toContain("codex-side · 5h 12%");

    act(() => {
      useAcpQuotaStore.setState((s) => ({
        byProvider: {
          ...s.byProvider,
          "codex-side": {
            ...CODEX_SIDE,
            buckets: [
              { ...CODEX_SIDE.buckets[0]!, remainingFraction: 0.9, remainingPercent: 90 },
              CODEX_SIDE.buckets[1]!
            ]
          }
        }
      }));
    });
    expect(m.host.querySelector('[data-slot="quota-segment-readout"]')?.textContent).toContain("codex-side · 5h 90%");
  });

  test("QuotasTab labels unlimited org budgets separately from personal credits and wraps long expanded errors", async () => {
    const unlimitedOrg: AcpProviderQuotaEntry = {
      providerId: "cindy-unlim",
      providerName: "Cindy Enterprise",
      status: "ok",
      groupName: "Cindy organization",
      buckets: [],
      balance: {
        kind: "org",
        unlimited: true,
        spend: 420.5,
        maxBudget: null,
        currency: "USD",
        budgetResetAt: null,
        todaySpend: 12.25,
        dailyLimitEnabled: false,
        orgName: "Enterprise"
      },
      fetchedAt: NOW_ISO,
      cached: false
    };
    const longErr: AcpProviderQuotaEntry = {
      providerName: "codex-backup",
      status: "error",
      error: "Authentication failed: refresh token expired while contacting https://auth.example.invalid/oauth/token",
      fetchedAt: NOW_ISO
    };

    useAcpQuotaStore.setState({
      lastKnownGroup: { "codex-backup": { groupName: "Codex", isCindy: false } }
    });
    mockFetch(() => jsonResponse({ ok: true, providers: [CODEX_WORK, longErr, unlimitedOrg, CINDY_PERSONAL] }));

    const m = mount(<QuotasTab />);
    await settleUntil(() => m.host.querySelectorAll('[data-slot="quota-pool-card"]').length === 2, "two pools render");

    const cindyCard = m.host.querySelector<HTMLElement>('[data-pool-id="cindy"]')!;
    expect(cindyCard.textContent).toContain("Organization budget · Cindy Enterprise");
    expect(cindyCard.textContent).toContain("Unlimited · Spent $420.50");
    expect(cindyCard.textContent).toContain("Personal credits · Cindy Personal");
    expect(cindyCard.textContent).not.toContain("Personal balance");

    const codexToggle = m.host.querySelector<HTMLButtonElement>('[data-pool-id="group:codex"] [data-slot="quota-pool-toggle"]')!;
    act(() => {
      codexToggle.click();
    });
    const errEl = m.host.querySelector<HTMLElement>('[data-slot="quota-account-error"]')!;
    expect(errEl.textContent).toBe(longErr.error);
    expect(errEl.className.split(/\s+/)).not.toContain("truncate");
    expect(errEl.className.split(/\s+/)).toContain("break-words");
  });

  test("QuotasTab excludes unfetched accounts from ready and All healthy summaries", async () => {
    const unfetchedCodex: AcpProviderQuotaEntry = {
      providerId: "codex-new",
      providerName: "codex-new",
      status: "unfetched",
      groupName: "Codex",
      isCindy: false
    };
    const unfetchedCindy: AcpProviderQuotaEntry = {
      providerId: "cindy-new",
      providerName: "cindy-new",
      status: "unfetched",
      groupName: "Cindy",
      isCindy: true
    };
    mockFetch(() => jsonResponse({ ok: true, providers: [unfetchedCodex, unfetchedCindy] }));

    const m = mount(<QuotasTab />);
    await settleUntil(() => m.host.querySelectorAll('[data-slot="quota-pool-chip"]').length === 3, "pool chips render");

    expect(m.host.querySelector('[data-slot="quota-unchecked-summary"]')?.textContent).toContain("2 unchecked");
    expect(m.host.querySelector('[data-slot="quota-alert-summary"]') === null).toBe(true);
    expect(m.host.textContent).not.toContain("All healthy");

    const codexCard = m.host.querySelector<HTMLElement>('[data-pool-id="group:codex"]')!;
    expect(codexCard.textContent).toContain("Not checked yet.");
    expect(codexCard.textContent).not.toContain("Unavailable");
  });

  test("QuotasTab bounds pool refresh to at most 2 concurrent provider requests", async () => {
    const accounts: AcpProviderQuotaEntry[] = ["codex-1", "codex-2", "codex-3", "codex-4"].map((name) => ({
      ...CODEX_WORK,
      providerName: name
    }));
    let active = 0;
    let maxActive = 0;
    const resolvers: Array<() => void> = [];
    const seen = new Set<string>();
    mockFetch((call) => {
      if (call.url.includes("provider=")) {
        const provider = new URL(call.url, "http://localhost").searchParams.get("provider") ?? "";
        seen.add(provider);
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<Response>((resolve) => {
          resolvers.push(() => {
            active -= 1;
            const match = accounts.find((a) => a.providerName === provider) ?? CODEX_WORK;
            resolve(jsonResponse({ ok: true, providers: [match] }));
          });
        });
      }
      return jsonResponse({ ok: true, providers: accounts });
    });

    const m = mount(<QuotasTab />);
    await settleUntil(() => m.host.querySelector('[data-slot="quota-pool-refresh"]') !== null, "pool card renders");

    const poolRefresh = m.host.querySelector<HTMLButtonElement>('[data-slot="quota-pool-refresh"]')!;
    act(() => {
      poolRefresh.click();
    });
    await settleUntil(() => resolvers.length === 2, "two workers start first");
    expect(maxActive).toBe(2);
    expect(seen.size).toBe(2);

    while (resolvers.length > 0 || seen.size < 4) {
      const next = resolvers.shift();
      if (next) {
        act(() => {
          next();
        });
      }
      await settleUntil(() => resolvers.length > 0 || seen.size === 4, "next queued refresh starts");
    }
    while (resolvers.length > 0) {
      act(() => {
        resolvers.shift()!();
      });
    }
    await settleUntil(() => active === 0, "all pool refreshes complete");
    expect(maxActive).toBe(2);
    expect(seen.size).toBe(4);
  });
});
