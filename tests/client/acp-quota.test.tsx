import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { AcpProviderQuotaEntry, ThreadModelDto } from "../../src/shared/api-contracts.js";
import { AcpQuotaMenuBadge, AcpQuotaProviderCard, AcpQuotaRailText, AcpQuotaToolbarPill, ActivityAcpQuotaStrip } from "../../src/client/components/AcpQuota.js";
import { ActivityPage } from "../../src/client/routes/activity/ActivityPage.js";
import { ThreadModelControl } from "../../src/client/routes/window/chat/ThreadModelControl.js";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "../../src/client/shell/pane-header-slots.js";
import {
  ACP_QUOTA_STALE_REFRESH_MS, useAcpQuotaStore
} from "../../src/client/store/acp-quotas.js";
import { useAcpQuotaAutoRefresh } from "../../src/client/hooks/useAcpQuotaAutoRefresh.js";
import { useThreadModelsStore } from "../../src/client/store/thread-models.js";
import { useWakeRuntimeStore } from "../../src/client/store/wake-runtime.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, settleRounds, settleUntil } from "../helpers/mount.js";

const ref = (providerName: string, model: string) => ({
  ref: `${providerName}/${model}`,
  providerName,
  model,
  routeReasoningEffort: "high" as const,
  routeServiceTier: "" as const,
  serviceTiers: []
});

const AGY_QUOTA_OK: AcpProviderQuotaEntry = {
  providerName: "agy",
  status: "ok",
  groupName: "Gemini Models",
  buckets: [
    {
      id: "gemini-5h",
      name: "Five Hour Limit Remaining",
      window: "5h",
      remainingFraction: 0.71,
      remainingPercent: 71,
      resetAt: "2026-12-02T13:09:22.000Z"
    },
    {
      id: "gemini-weekly",
      name: "Weekly Limit Remaining",
      window: "weekly",
      remainingFraction: 0.7,
      remainingPercent: 70,
      resetAt: "2026-12-08T06:12:44.000Z"
    }
  ],
  fetchedAt: new Date().toISOString(),
  cached: false
};

afterEach(() => {
  runCleanups();
  useAcpQuotaStore.getState().reset();
  useThreadModelsStore.setState({ byThread: new Map(), revision: new Map(), latest: new Map(), applied: new Map(), writes: new Map() });
  useWakeRuntimeStore.getState().reset();
});

describe("ACP quota UI across Chat, Settings, and Activity", () => {
  test("AcpQuotaProviderCard supports manual refresh and ActivityAcpQuotaStrip hides when no agy provider exists", async () => {
    mockFetch(() => jsonResponse({ ok: true, providers: [] }));
    const empty = mount(<ActivityAcpQuotaStrip />);
    await settleRounds(3);
    expect(empty.host.querySelector('[data-slot="activity-acp-quotas"]') === null).toBe(true);
    empty.unmount();

    useAcpQuotaStore.getState().reset();
    let refreshed = false;
    mockFetch((call) => {
      if (call.url.includes("refresh=1")) {
        refreshed = true;
        return jsonResponse({ ok: true, providers: [AGY_QUOTA_OK] });
      }
      return jsonResponse({
        ok: true,
        providers: [{ providerName: "agy", status: "error", error: "proxy unreachable", fetchedAt: new Date().toISOString() }]
      });
    });

    const card = mount(<AcpQuotaProviderCard providerName="agy" />);
    await settleUntil(() => card.host.textContent?.includes("proxy unreachable") ?? false, "error state shown");

    const refreshBtn = card.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh agy quota"]')!;
    act(() => {
      refreshBtn.click();
    });
    await settleUntil(() => card.host.textContent?.includes("71% remaining") ?? false, "refreshed state shown");
    expect(refreshed).toBe(true);
  });

  test("store keeps single-provider refresh separate from full-list discovery and clears flags on markStale", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const urls: string[] = [];

    mockFetch(async (call) => {
      urls.push(call.url);
      if (call.url.includes("provider=agy1")) {
        await firstGate;
        return jsonResponse({ ok: true, providers: [{ ...AGY_QUOTA_OK, providerName: "agy1" }] });
      }
      return jsonResponse({
        ok: true,
        providers: [
          { ...AGY_QUOTA_OK, providerName: "agy1" },
          { ...AGY_QUOTA_OK, providerName: "agy2" }
        ]
      });
    });

    // Starting a provider refresh and invalidating via markStale clears refreshing flags immediately.
    const pending = useAcpQuotaStore.getState().refreshProvider("agy1");
    expect(useAcpQuotaStore.getState().refreshing.agy1).toBe(true);
    useAcpQuotaStore.getState().markStale();
    expect(useAcpQuotaStore.getState().refreshing).toEqual({});
    expect(useAcpQuotaStore.getState().loading).toBe(false);
    releaseFirst();
    await pending;
    expect(useAcpQuotaStore.getState().refreshing).toEqual({});

    // A single-provider refresh before full-list load must not prevent ensureLoaded from discovering other providers.
    const secondRefresh = useAcpQuotaStore.getState().refreshProvider("agy1");
    await secondRefresh;
    expect(useAcpQuotaStore.getState().loaded).toBe(false);
    await useAcpQuotaStore.getState().ensureLoaded();
    expect(useAcpQuotaStore.getState().loaded).toBe(true);
    expect(useAcpQuotaStore.getState().providerNames).toEqual(["agy1", "agy2"]);
    expect(urls.some((u) => u.endsWith("/api/settings/acp/quotas?cachedOnly=1"))).toBe(true);

    // Progressive SSE updates via applyEntry update the store mid-refreshAll and are not clobbered by stale results.
    useAcpQuotaStore.getState().reset();
    let releaseRefreshAll!: () => void;
    const refreshAllGate = new Promise<void>((r) => {
      releaseRefreshAll = r;
    });
    mockFetch(async () => {
      await refreshAllGate;
      return jsonResponse({
        ok: true,
        providers: [
          { ...AGY_QUOTA_OK, providerId: "agy1", providerName: "agy1" },
          { ...AGY_QUOTA_OK, providerId: "agy2", providerName: "agy2" }
        ]
      });
    });
    const pendingAll = useAcpQuotaStore.getState().refreshAll();
    const freshViaSse: AcpProviderQuotaEntry = {
      ...AGY_QUOTA_OK,
      providerId: "agy1",
      providerName: "agy1",
      buckets: AGY_QUOTA_OK.buckets.map((b) => (b.window === "5h" ? { ...b, remainingPercent: 42 } : b))
    };
    useAcpQuotaStore.getState().applyEntry(freshViaSse);
    const mid = useAcpQuotaStore.getState().byProvider.agy1;
    expect(mid?.status).toBe("ok");
    if (mid?.status === "ok") {
      expect(mid.buckets[0]?.remainingPercent).toBe(42);
    }
    releaseRefreshAll();
    await pendingAll;
    const after = useAcpQuotaStore.getState().byProvider.agy1;
    if (after?.status === "ok") {
      expect(after.buckets[0]?.remainingPercent).toBe(42);
    }
    expect(useAcpQuotaStore.getState().providerNames).toEqual(["agy1", "agy2"]);

    // An older full-list response finishing AFTER a newer single-provider refresh must not revert the newer quota.
    useAcpQuotaStore.getState().reset();
    let releaseList!: () => void;
    const listGate = new Promise<void>((r) => {
      releaseList = r;
    });
    mockFetch(async (call) => {
      if (call.url.includes("provider=agy")) {
        return jsonResponse({
          ok: true,
          providers: [
            {
              ...AGY_QUOTA_OK,
              buckets: AGY_QUOTA_OK.buckets.map((b) => (b.window === "5h" ? { ...b, remainingPercent: 10 } : b))
            }
          ]
        });
      }
      await listGate;
      return jsonResponse({
        ok: true,
        providers: [
          {
            ...AGY_QUOTA_OK,
            buckets: AGY_QUOTA_OK.buckets.map((b) => (b.window === "5h" ? { ...b, remainingPercent: 80 } : b))
          }
        ]
      });
    });

    const slowList = useAcpQuotaStore.getState().ensureLoaded();
    await useAcpQuotaStore.getState().refreshProvider("agy");
    releaseList();
    await slowList;
    const finalEntry = useAcpQuotaStore.getState().byProvider.agy;
    expect(finalEntry?.status === "ok" ? finalEntry.buckets[0]?.remainingPercent : null).toBe(10);
  });

  test("ActivityPage Refresh retries quota discovery after an initial quota fetch failure", async () => {
    let failQuota = true;
    let quotaCalls = 0;
    const emptySummary = {
      days: 30,
      models: [],
      ledger: { days: [], agents: [], priceDataDate: null },
      spend: { micros: 0, reportedMicros: 0, estimated: false, pricedCalls: 0, unpricedCalls: 0, includedCalls: 0, pendingCalls: 0 },
      daily: [],
      dates: [],
      group: "model",
      groups: []
    };

    mockFetch((call) => {
      if (call.url.includes("/api/settings/acp/quotas")) {
        quotaCalls++;
        if (failQuota) throw new TypeError("network down");
        return jsonResponse({ ok: true, providers: [AGY_QUOTA_OK] });
      }
      if (call.url.includes("/api/activity/summary")) {
        return jsonResponse(emptySummary);
      }
      return jsonResponse({ ok: true, models: [], purposes: [] });
    });

    const m = mount(
      <MemoryRouter initialEntries={["/activity?tab=quotas"]}>
        <PaneHeaderSlotsProvider>
          <PaneHeaderActionsSlot />
          <ActivityPage />
        </PaneHeaderSlotsProvider>
      </MemoryRouter>
    );
    await settleUntil(() => quotaCalls === 1 && !useAcpQuotaStore.getState().loading, "initial failed quota call settled");
    expect(useAcpQuotaStore.getState().loaded).toBe(false);
    expect(m.host.querySelector('[data-slot="quota-pool-card"]') === null).toBe(true);

    failQuota = false;
    const refreshBtn = m.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    act(() => {
      refreshBtn.click();
    });
    await settleUntil(
      () => m.host.querySelector('[data-slot="quota-pool-card"]')?.textContent?.includes("71%") ?? false,
      "quotas tab recovers after Activity Refresh"
    );
    expect(quotaCalls).toBe(2);
    expect(useAcpQuotaStore.getState().loaded).toBe(true);
    m.unmount();

    // Rediscover newly added agy providers on manual Refresh even after an empty initial load.
    useAcpQuotaStore.getState().reset();
    let configured = false;
    let emptyCalls = 0;
    mockFetch((call) => {
      if (call.url.includes("/api/settings/acp/quotas")) {
        emptyCalls++;
        return jsonResponse({ ok: true, providers: configured ? [AGY_QUOTA_OK] : [] });
      }
      if (call.url.includes("/api/activity/summary")) {
        return jsonResponse(emptySummary);
      }
      return jsonResponse({ ok: true, models: [], purposes: [] });
    });

    const m2 = mount(
      <MemoryRouter initialEntries={["/activity?tab=quotas"]}>
        <PaneHeaderSlotsProvider>
          <PaneHeaderActionsSlot />
          <ActivityPage />
        </PaneHeaderSlotsProvider>
      </MemoryRouter>
    );
    await settleUntil(() => emptyCalls === 1 && useAcpQuotaStore.getState().loaded, "empty quota list loaded");
    expect(m2.host.querySelector('[data-slot="quota-pool-card"]') === null).toBe(true);
    expect(m2.host.querySelector('[data-slot="activity-quotas-empty"]') !== null).toBe(true);

    configured = true;
    const refreshBtn2 = m2.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    act(() => {
      refreshBtn2.click();
    });
    await settleUntil(
      () => m2.host.querySelector('[data-slot="quota-pool-card"]')?.textContent?.includes("71%") ?? false,
      "quotas tab appears after rediscovery on Refresh"
    );
    expect(emptyCalls).toBe(2);
  });

  test("error pills use destructive styling, Refresh keeps coarse hit target, footer omits duplicate groupName, and Activity strip wraps in Section and follows providerFilter", async () => {
    const codexQuota: AcpProviderQuotaEntry = {
      ...AGY_QUOTA_OK,
      providerName: "codex-pro",
      groupName: "Codex Pro"
    };
    const state: ThreadModelDto = {
      default: ref("agy", "gemini-4-neon"),
      override: null,
      choices: [
        { providerName: "openai", models: [ref("openai", "gpt-5")] },
        { providerName: "agy", acpQuota: true, models: [ref("agy", "gemini-4-neon")] }
      ],
      reasoningEffort: null,
      serviceTier: null,
      routeReasoningEffort: "high",
      routeServiceTier: "",
      serviceTiers: []
    };

    mockFetch((call) => {
      if (call.url.includes("/api/settings/acp/quotas")) {
        return jsonResponse({
          ok: true,
          providers: [{ providerName: "agy", status: "error", error: "cli offline", fetchedAt: new Date().toISOString() }]
        });
      }
      return jsonResponse({ model: state });
    });

    const control = mount(<ThreadModelControl threadId="thr_err_tone" wakeId={null} />);
    await settleUntil(
      () => control.host.querySelector('[data-slot="acp-quota-pill"]')?.getAttribute("aria-label")?.includes("unavailable") ?? false,
      "error pill renders"
    );
    const pill = control.host.querySelector<HTMLElement>('[data-slot="acp-quota-pill"]')!;
    expect(pill.className.split(/\s+/)).toContain("text-destructive");
    expect(pill.firstElementChild?.className.split(/\s+/)).toContain("bg-destructive");
    control.unmount();

    const menuBadge = mount(<AcpQuotaMenuBadge providerName="agy" />);
    const badge = menuBadge.host.querySelector<HTMLElement>('[data-slot="acp-quota-menu-badge"]')!;
    expect(badge.textContent).toBe("Unavailable");
    expect(badge.className.split(/\s+/)).toContain("text-destructive");
    menuBadge.unmount();

    // Refresh hit target, deduplicated groupName, and ActivityAcpQuotaStrip Section + providerFilter.
    useAcpQuotaStore.getState().reset();
    mockFetch(() => jsonResponse({ ok: true, providers: [AGY_QUOTA_OK, codexQuota] }));

    const strip = mount(<ActivityAcpQuotaStrip />);
    await settleUntil(() => strip.host.querySelector('[data-slot="activity-acp-quotas"]') !== null, "strip mounts");
    expect(strip.host.querySelector('[data-slot="section-title"]')?.textContent).toBe("Subscription quotas");
    const refreshBtn = strip.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh codex-pro quota"]')!;
    expect(refreshBtn.className.split(/\s+/)).toEqual(expect.arrayContaining(["hit", "relative"]));
    // "Codex Pro" appears once in the heading ("Codex Pro quota"), not duplicated in the footer.
    const codexMatches = (strip.host.textContent ?? "").match(/Codex Pro/g) ?? [];
    expect(codexMatches).toHaveLength(1);

    // Filtering to a single ACP provider shows only that provider; non-ACP provider hides the section.
    strip.rerender(<ActivityAcpQuotaStrip providerFilter="codex-pro" />);
    expect(strip.host.querySelectorAll('[data-slot="acp-quota-details"]')).toHaveLength(1);
    expect(strip.host.textContent).toContain("codex-pro");
    expect(strip.host.textContent).not.toContain("Gemini Models quota");

    strip.rerender(<ActivityAcpQuotaStrip providerFilter="openai" />);
    expect(strip.host.querySelector('[data-slot="activity-acp-quotas"]') === null).toBe(true);
    expect(strip.host.querySelector('[data-slot="section-title"]') === null).toBe(true);

    // An explicit empty-string provider filter (legacy unlinked model) stays filtered, not wildcard.
    strip.rerender(<ActivityAcpQuotaStrip providerFilter="" />);
    expect(strip.host.querySelector('[data-slot="activity-acp-quotas"]') === null).toBe(true);
    expect(strip.host.querySelector('[data-slot="section-title"]') === null).toBe(true);
  });

  test("compact quota pill and rail text label the tightest window (5h vs 7d) and tie-break by fraction", () => {
    const setBuckets = (b5h: [number, number], b7d: [number, number]) => {
      useAcpQuotaStore.setState({
        loaded: true,
        loading: false,
        providerNames: ["agy"],
        byProvider: {
          agy: {
            ...AGY_QUOTA_OK,
            buckets: [
              { ...AGY_QUOTA_OK.buckets[0]!, remainingFraction: b5h[0], remainingPercent: b5h[1] },
              { ...AGY_QUOTA_OK.buckets[1]!, remainingFraction: b7d[0], remainingPercent: b7d[1] }
            ]
          }
        }
      });
    };

    // 5h is tighter -> shows "5h 24%"
    setBuckets([0.24, 24], [0.7, 70]);
    const pill = mount(<AcpQuotaToolbarPill providerName="agy" compact />);
    const rail = mount(<AcpQuotaRailText providerName="agy" />);
    expect(pill.host.querySelector('[data-slot="acp-quota-pill"]')?.textContent).toBe("5h 24%");
    expect(rail.host.textContent).toBe("5h 24%");

    // 7d is tighter -> shows "7d 12%"
    setBuckets([0.85, 85], [0.12, 12]);
    pill.rerender(<AcpQuotaToolbarPill providerName="agy" compact />);
    rail.rerender(<AcpQuotaRailText providerName="agy" />);
    expect(pill.host.querySelector('[data-slot="acp-quota-pill"]')?.textContent).toBe("7d 12%");
    expect(rail.host.textContent).toBe("7d 12%");

    // Same rounded percent -> lower remainingFraction wins ("7d 70%")
    setBuckets([0.704, 70], [0.696, 70]);
    pill.rerender(<AcpQuotaToolbarPill providerName="agy" compact />);
    expect(pill.host.querySelector('[data-slot="acp-quota-pill"]')?.textContent).toBe("7d 70%");

    // Exact tie -> preserves bucket order (shortest window first: "5h 100%")
    setBuckets([1, 100], [1, 100]);
    pill.rerender(<AcpQuotaToolbarPill providerName="agy" compact />);
    expect(pill.host.querySelector('[data-slot="acp-quota-pill"]')?.textContent).toBe("5h 100%");
  });

  test("useAcpQuotaAutoRefresh and mount-triggered views skip refreshStale=1 while hidden and refresh when visible", async () => {
    const urls: string[] = [];
    const liveNow = Date.now();
    const staleEntry: AcpProviderQuotaEntry = {
      ...AGY_QUOTA_OK,
      fetchedAt: new Date(liveNow - ACP_QUOTA_STALE_REFRESH_MS - 10_000).toISOString(),
      buckets: [{ ...AGY_QUOTA_OK.buckets[0]!, remainingPercent: 55, resetAt: new Date(liveNow + 60 * 60_000).toISOString() }]
    };
    const refreshedEntry: AcpProviderQuotaEntry = {
      ...staleEntry,
      fetchedAt: new Date(liveNow).toISOString(),
      buckets: [{ ...staleEntry.buckets[0]!, remainingPercent: 88 }]
    };
    mockFetch((call) => {
      urls.push(call.url);
      if (call.url.includes("refreshStale=1")) {
        return jsonResponse({ ok: true, providers: [refreshedEntry] });
      }
      return jsonResponse({ ok: true, providers: [staleEntry] });
    });

    const origDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let visState: DocumentVisibilityState = "hidden";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visState });
    onCleanup(() => {
      if (origDescriptor) Object.defineProperty(document, "visibilityState", origDescriptor);
      else delete (document as unknown as Record<string, unknown>).visibilityState;
    });

    function Host() {
      useAcpQuotaAutoRefresh();
      return <AcpQuotaProviderCard providerName="agy" />;
    }

    // Mounted while hidden: only cachedOnly=1 hydrates UI; no upstream refreshStale=1 fires.
    mount(<Host />);
    await settleRounds(3);
    expect(urls.some((u) => u.includes("refreshStale=1"))).toBe(false);

    // Switching back to visible triggers refreshStale=1 for stale entries.
    visState = "visible";
    act(() => {
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    await settleUntil(() => urls.some((u) => u.includes("refreshStale=1")), "refreshStale runs when visible");
    expect(urls.some((u) => u.includes("cachedOnly=1"))).toBe(true);
    await settleUntil(
      () => {
        const cur = useAcpQuotaStore.getState().byProvider.agy;
        return cur?.status === "ok" && cur.buckets[0]?.remainingPercent === 88;
      },
      "store updated with refreshed quota"
    );
  });
});
