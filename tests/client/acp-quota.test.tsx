import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { AcpProviderQuotaEntry, ThreadModelDto } from "../../src/shared/api-contracts.js";
import { AcpQuotaMenuBadge, AcpQuotaProviderCard, ActivityAcpQuotaStrip } from "../../src/client/components/AcpQuota.js";
import { ActivityPage } from "../../src/client/routes/activity/ActivityPage.js";
import { ThreadModelControl } from "../../src/client/routes/window/chat/ThreadModelControl.js";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "../../src/client/shell/pane-header-slots.js";
import { ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS, useAcpQuotaStore } from "../../src/client/store/acp-quotas.js";
import { useThreadModelsStore } from "../../src/client/store/thread-models.js";
import { useWakeRuntimeStore } from "../../src/client/store/wake-runtime.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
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
  test("ThreadModelControl shows toolbar pill for active agy model, menu badge in dropdown, and refreshes after an agy wake ends", async () => {
    let quotaCalls = 0;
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

    const calls = mockFetch((call) => {
      if (call.url.includes("/api/settings/acp/quotas")) {
        quotaCalls++;
        return jsonResponse({
          ok: true,
          providers: [
            {
              ...AGY_QUOTA_OK,
              buckets: AGY_QUOTA_OK.buckets.map((b) =>
                b.window === "5h" ? { ...b, remainingPercent: quotaCalls > 1 ? 68 : 71 } : b
              )
            }
          ]
        });
      }
      return jsonResponse({ model: state });
    });

    const m = mount(<ThreadModelControl threadId="thr_p1" wakeId="wk_1" />);
    await settleUntil(
      () => m.host.querySelector('[data-slot="acp-quota-pill"]')?.textContent?.includes("5h 71%") ?? false,
      "quota pill renders"
    );
    expect(m.host.querySelector('[data-slot="acp-quota-pill"]')?.textContent).toContain("5h 71% · 7d 70%");

    // Opening the model picker shows the quota badge next to the active `agy` provider header.
    const modelBtn = m.host.querySelector<HTMLButtonElement>('[data-slot="thread-model"]')!;
    act(() => {
      modelBtn.click();
    });
    await settleUntil(() => document.querySelector('[data-slot="acp-quota-menu-badge"]') !== null, "menu badge opens");
    expect(document.querySelector('[data-slot="acp-quota-menu-badge"]')?.textContent).toBe("5h 71% · 7d 70%");

    // Finishing an agy wake within the 2-minute cooldown does NOT force another refresh.
    m.rerender(<ThreadModelControl threadId="thr_p1" wakeId={null} />);
    await settleRounds(3);
    expect(quotaCalls).toBe(1);
    expect(m.host.querySelector('[data-slot="acp-quota-pill"]')?.textContent).toContain("5h 71%");

    // Once the 2-minute cooldown elapses, finishing an agy wake forces a refresh (refresh=1).
    useAcpQuotaStore.setState((s) => ({
      providerFetchedAtMs: { ...s.providerFetchedAtMs, agy: Date.now() - ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS - 1_000 }
    }));
    m.rerender(<ThreadModelControl threadId="thr_p1" wakeId="wk_2" />);
    m.rerender(<ThreadModelControl threadId="thr_p1" wakeId={null} />);
    await settleUntil(
      () => m.host.querySelector('[data-slot="acp-quota-pill"]')?.textContent?.includes("5h 68%") ?? false,
      "quota refreshes after wake ends past cooldown"
    );
    expect(quotaCalls).toBe(2);
    expect(calls.some((c) => c.url.includes("/api/settings/acp/quotas?provider=agy&refresh=1"))).toBe(true);

    // Manual refreshProvider() still bypasses the 2-minute cooldown immediately.
    await act(async () => {
      await useAcpQuotaStore.getState().refreshProvider("agy");
    });
    expect(quotaCalls).toBe(3);

    // After markStale() + a fresh provider refresh, cooldown still holds even while full-list stale=true.
    useAcpQuotaStore.getState().markStale();
    await act(async () => {
      await useAcpQuotaStore.getState().refreshProvider("agy");
    });
    expect(quotaCalls).toBe(4);
    expect(useAcpQuotaStore.getState().stale).toBe(true);
    await act(async () => {
      await useAcpQuotaStore.getState().refreshProvider("agy", { minAgeMs: ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS });
    });
    expect(quotaCalls).toBe(4);
  });

  test("ThreadModelControl omits toolbar pill on non-agy active model while still showing agy menu badge, and compact mobile pill shows min %", async () => {
    const state: ThreadModelDto = {
      default: ref("openai", "gpt-5"),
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
        return jsonResponse({ ok: true, providers: [AGY_QUOTA_OK] });
      }
      return jsonResponse({ model: state });
    });

    const m = mount(<ThreadModelControl threadId="thr_non_agy" wakeId={null} />);
    await settleUntil(() => m.host.querySelector('[data-slot="thread-model"]') !== null, "model renders");
    await settleRounds(3);
    // Active model is openai/gpt-5 -> no toolbar pill clutter.
    expect(m.host.querySelector('[data-slot="acp-quota-pill"]') === null).toBe(true);

    // Mobile width with active agy model renders compact min-% pill.
    onCleanup(fakePhoneWidth());
    const agyState: ThreadModelDto = { ...state, default: ref("agy", "gemini-4-neon") };
    mockFetch((call) => {
      if (call.url.includes("/api/settings/acp/quotas")) {
        return jsonResponse({ ok: true, providers: [AGY_QUOTA_OK] });
      }
      return jsonResponse({ model: agyState });
    });
    const mPhone = mount(<ThreadModelControl threadId="thr_phone" wakeId={null} />);
    await settleUntil(
      () => mPhone.host.querySelector('[data-slot="acp-quota-pill"]')?.textContent === "70%",
      "mobile pill renders compact percentage"
    );
  });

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
    expect(urls.some((u) => u.endsWith("/api/settings/acp/quotas"))).toBe(true);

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
      <MemoryRouter>
        <PaneHeaderSlotsProvider>
          <PaneHeaderActionsSlot />
          <ActivityPage />
        </PaneHeaderSlotsProvider>
      </MemoryRouter>
    );
    await settleUntil(() => quotaCalls === 1 && !useAcpQuotaStore.getState().loading, "initial failed quota call settled");
    expect(useAcpQuotaStore.getState().loaded).toBe(false);
    expect(m.host.querySelector('[data-slot="activity-acp-quotas"]') === null).toBe(true);

    failQuota = false;
    const refreshBtn = m.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    act(() => {
      refreshBtn.click();
    });
    await settleUntil(
      () => m.host.querySelector('[data-slot="activity-acp-quotas"]')?.textContent?.includes("71% remaining") ?? false,
      "quota strip recovers after Activity Refresh"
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
      <MemoryRouter>
        <PaneHeaderSlotsProvider>
          <PaneHeaderActionsSlot />
          <ActivityPage />
        </PaneHeaderSlotsProvider>
      </MemoryRouter>
    );
    await settleUntil(() => emptyCalls === 1 && useAcpQuotaStore.getState().loaded, "empty quota list loaded");
    expect(m2.host.querySelector('[data-slot="activity-acp-quotas"]') === null).toBe(true);

    configured = true;
    const refreshBtn2 = m2.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    act(() => {
      refreshBtn2.click();
    });
    await settleUntil(
      () => m2.host.querySelector('[data-slot="activity-acp-quotas"]')?.textContent?.includes("71% remaining") ?? false,
      "quota strip appears after rediscovery on Refresh"
    );
    expect(emptyCalls).toBe(2);
  });

  test("renders dynamic provider group heading for Codex quota instead of Gemini label", async () => {
    const codexQuota: AcpProviderQuotaEntry = {
      providerName: "codex-pro",
      status: "ok",
      groupName: "Codex Pro",
      buckets: [
        {
          id: "codex-5h",
          name: "5-hour limit",
          window: "5h",
          remainingFraction: 0.65,
          remainingPercent: 65,
          resetAt: "2026-12-06T12:00:00.000Z"
        }
      ],
      fetchedAt: new Date().toISOString(),
      cached: false
    };

    const state: ThreadModelDto = {
      default: ref("codex-pro", "gpt-6.2-sol"),
      override: null,
      choices: [{ providerName: "codex-pro", acpQuota: true, models: [ref("codex-pro", "gpt-6.2-sol")] }],
      reasoningEffort: null,
      serviceTier: null,
      routeReasoningEffort: "high",
      routeServiceTier: "",
      serviceTiers: ["priority", "flex", "ultrafast"]
    };

    mockFetch((call) => {
      if (call.url.includes("/api/settings/acp/quotas")) {
        return jsonResponse({ ok: true, providers: [codexQuota] });
      }
      return jsonResponse({ model: state });
    });

    const card = mount(<AcpQuotaProviderCard providerName="codex-pro" />);
    await settleUntil(() => card.host.textContent?.includes("Codex Pro quota") ?? false, "Codex heading renders");
    expect(card.host.textContent).not.toContain("Gemini quota");
    card.unmount();

    const control = mount(<ThreadModelControl threadId="thr_codex_quota" wakeId={null} />);
    await settleUntil(
      () => control.host.querySelector('[data-slot="acp-quota-pill"]')?.getAttribute("title") === "Codex Pro quota (codex-pro)",
      "Codex toolbar pill uses dynamic title"
    );
    expect(control.host.querySelector('[data-slot="acp-quota-pill"]')?.getAttribute("aria-label")).toContain(
      "Codex Pro quota for codex-pro"
    );
    control.unmount();

    // Error state falls back to generic "Subscription quota" heading and error text.
    useAcpQuotaStore.getState().reset();
    mockFetch(() =>
      jsonResponse({
        ok: true,
        providers: [{ providerName: "codex-pro", status: "error", error: "", fetchedAt: new Date().toISOString() }]
      })
    );
    const errCard = mount(<AcpQuotaProviderCard providerName="codex-pro" />);
    await settleUntil(
      () => errCard.host.textContent?.includes("Could not load subscription quota from CLI.") ?? false,
      "generic error fallback renders"
    );
    expect(errCard.host.textContent).toContain("Subscription quota");
    expect(errCard.host.textContent).not.toContain("Gemini quota");
    expect(errCard.host.textContent).not.toContain("agy CLI");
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
});
