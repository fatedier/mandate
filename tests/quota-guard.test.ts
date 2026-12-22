import { describe, expect, test } from "bun:test";
import { ModelPauses, FIRST_PAUSE_MS } from "../src/server/modules/llm/model-pauses.js";
import { createQuotaGuard, evaluateQuotaViolation } from "../src/server/modules/llm/quota-guard.js";
import { createQuotaPauseUnlocker } from "../src/server/modules/llm/quota-pause-unlock.js";
import { runLlmCandidates } from "../src/server/modules/llm/run-candidates.js";
import { applySingleProviderPatch } from "../src/server/modules/settings/config-section-patches.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import { ProviderStore } from "../src/server/modules/settings/provider-store.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import { buildModelStatusList } from "../src/server/modules/activity/failover-status.js";
import { FailoverEventStore } from "../src/server/modules/activity/failover-store.js";
import type { Config, ProviderConfig } from "../src/server/config/types.js";
import type { AcpProviderQuotaEntry } from "../src/shared/api/settings.js";
import { freshStoresEnv } from "./helpers/fixtures.js";

function makeConfig(providers: Record<string, ProviderConfig>): Config {
  return {
    models: {
      default: { model: "", reasoningEffort: "provider-default", modelFallbacks: [] },
      providers,
      prices: { autoUpdate: false }
    },
    agent: {
      personal: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      personalFallbacks: [],
      manager: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      managerFallbacks: [],
      worker: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      workerFallbacks: [],
      voiceAssistant: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      voiceAssistantFallbacks: [],
      fast: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      fastFallbacks: [],
      fastRouteSet: false,
      page: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      pageFallbacks: [],
      pageRouteSet: false,
      dream: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      dreamFallbacks: [],
      extraction: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      extractionFallbacks: [],
      decision: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      judgementLlm: { providerName: "", provider: "", providerType: "", model: "", modelRef: "", reasoningEffort: "provider-default", baseURL: "", organizationId: "", apiKey: "", serviceTier: "" },
      judgementLlmFallbacks: []
    }
  } as unknown as Config;
}

describe("low-quota auto-pause guard (1B + 2A + 3A)", () => {
  test("provider default + model custom override + model explicit off (0) reconcile cleanly across any quota window", async () => {
    let now = Date.parse("2026-12-18T04:00:00.000Z");
    const pauses = new ModelPauses({ now: () => now });
    const events: Array<{ type: string; ref: string; source: string; reason: string | null }> = [];
    pauses.onEvent((ev) => events.push({ type: ev.type, ref: ev.ref, source: ev.source, reason: ev.reason }));

    let cfg = makeConfig({
      prv_cindy: {
        name: "cindy",
        type: "cindy",
        baseURL: "",
        apiKey: "",
        quotaPauseBelowPercent: 20,
        models: [
          { id: "opus", input: ["text"] },
          { id: "sonnet", input: ["text"], quotaPauseBelowPercent: 10 },
          { id: "flash", input: ["text"], quotaPauseBelowPercent: 0 }
        ]
      }
    });

    const cached: AcpProviderQuotaEntry[] = [];
    const guard = createQuotaGuard({
      modelPauses: pauses,
      config: () => cfg,
      getCachedQuotas: async () => cached
    });

    const resetAt = "2026-12-19T00:00:00.000Z";
    const entry14: AcpProviderQuotaEntry = {
      providerId: "prv_cindy",
      providerName: "cindy",
      status: "ok",
      groupName: "Cindy",
      buckets: [
        { id: "cindy-daily", name: "Today", window: "daily", remainingFraction: 0.14, remainingPercent: 14, resetAt },
        { id: "cindy-monthly", name: "Monthly budget", window: "monthly", remainingFraction: 0.85, remainingPercent: 85, resetAt: "2027-01-01T00:00:00.000Z" }
      ],
      fetchedAt: new Date(now).toISOString(),
      cached: false
    };
    cached.push(entry14);

    guard.reconcileProvider("prv_cindy", entry14, { nowMs: now });

    // opus follows account default (20%) -> paused at 14%
    expect(pauses.blockedUntil("prv_cindy/opus")).toBe(Date.parse(resetAt));
    // sonnet overrides to 10% -> still active at 14%
    expect(pauses.blockedUntil("prv_cindy/sonnet")).toBeNull();
    // flash explicitly disables guard (0) -> never paused
    expect(pauses.blockedUntil("prv_cindy/flash")).toBeNull();

    // Repeated reconciliation at 12% updates reason silently without duplicating paused events.
    const entry12: AcpProviderQuotaEntry = {
      ...entry14,
      buckets: [
        { ...entry14.buckets[0]!, remainingFraction: 0.12, remainingPercent: 12 },
        entry14.buckets[1]!
      ]
    };
    guard.reconcileProvider("prv_cindy", entry12, { nowMs: now });
    expect(events.filter((e) => e.ref === "prv_cindy/opus")).toHaveLength(1);
    expect(pauses.snapshot().find((s) => s.ref === "prv_cindy/opus")?.reason).toContain("Today 12% < 20%");

    // Dropping to 9% also triggers sonnet (model override 10%), while flash stays active.
    const entry9: AcpProviderQuotaEntry = {
      ...entry14,
      buckets: [
        { ...entry14.buckets[0]!, remainingFraction: 0.09, remainingPercent: 9 },
        entry14.buckets[1]!
      ]
    };
    guard.reconcileProvider("prv_cindy", entry9, { nowMs: now });
    expect(pauses.blockedUntil("prv_cindy/sonnet")).toBe(Date.parse(resetAt));
    expect(pauses.blockedUntil("prv_cindy/flash")).toBeNull();

    // Recovering to 20% clears both opus and sonnet automatically.
    const entry20: AcpProviderQuotaEntry = {
      ...entry14,
      buckets: [
        { ...entry14.buckets[0]!, remainingFraction: 0.2, remainingPercent: 20 },
        entry14.buckets[1]!
      ]
    };
    guard.reconcileProvider("prv_cindy", entry20, { nowMs: now });
    expect(pauses.blockedUntil("prv_cindy/opus")).toBeNull();
    expect(pauses.blockedUntil("prv_cindy/sonnet")).toBeNull();
    expect(events.some((e) => e.ref === "prv_cindy/opus" && e.type === "recovered" && e.source === "quota_guard")).toBe(true);

    // Non-percentage snapshots (Cindy personal credits) fail open without pausing.
    const personalEntry: AcpProviderQuotaEntry = {
      providerId: "prv_cindy",
      providerName: "cindy",
      status: "ok",
      groupName: "Cindy",
      buckets: [],
      balance: {
        kind: "personal",
        available: "5.00",
        planCredits: "5.00",
        purchasedCredits: "0",
        promotionalCredits: "0",
        observedAt: new Date(now).toISOString()
      },
      fetchedAt: new Date(now).toISOString(),
      cached: false
    };
    guard.reconcileProvider("prv_cindy", personalEntry, { nowMs: now });
    expect(pauses.quotaGuardedRefs()).toEqual([]);

    // Raising threshold on config reload + reconcileAll immediately pauses from cached snapshot.
    cfg = makeConfig({
      prv_cindy: {
        ...cfg.models.providers.prv_cindy!,
        quotaPauseBelowPercent: 30
      }
    });
    cached.splice(0, cached.length, entry20);
    await guard.reconcileAll({ source: "settings_saved", nowMs: now });
    expect(pauses.blockedUntil("prv_cindy/opus")).not.toBeNull();
    // Unrelated modelPauses.clear() preserves quota guards.
    pauses.clear();
    expect(pauses.blockedUntil("prv_cindy/opus")).not.toBeNull();
    // Clearing threshold in config + reconcileAll removes the guard with source "settings_saved".
    cfg = makeConfig({
      prv_cindy: {
        ...cfg.models.providers.prv_cindy!,
        quotaPauseBelowPercent: undefined
      }
    });
    await guard.reconcileAll({ source: "settings_saved", nowMs: now });
    expect(pauses.blockedUntil("prv_cindy/opus")).toBeNull();
    expect(events.at(-1)).toMatchObject({ type: "resumed", ref: "prv_cindy/opus", source: "settings_saved" });
  });

  test("runLlmCandidates skips quota-guarded models for free fallbacks and falls through gracefully when all are paused (3A) without clearing guard", async () => {
    let now = 1_700_000_000_000;
    const pauses = new ModelPauses({ now: () => now });
    pauses.setQuotaGuard("prv_agy/gemini-4-neon", { until: null, reason: "Weekly limit 14% < 20% (account default)" });

    // Even past FIRST_PAUSE_MS, quota guard never yields a trial check ticket.
    now += FIRST_PAUSE_MS * 4;
    expect(pauses.blockedUntil("prv_agy/gemini-4-neon")).toBe(now + FIRST_PAUSE_MS);
    expect(pauses.begin("prv_agy/gemini-4-neon")).toBeNull();

    // Multi-step chain skips guarded primary and runs healthy fallback.
    const calledMulti: string[] = [];
    const resMulti = await runLlmCandidates({
      candidates: ["prv_agy/gemini-4-neon", "prv_api/gpt-6.2-sol"],
      pauses: { record: pauses, modelOf: (c) => c },
      attempt: async (c) => {
        calledMulti.push(c);
        return `ok:${c}`;
      }
    });
    expect(resMulti).toBe("ok:prv_api/gpt-6.2-sol");
    expect(calledMulti).toEqual(["prv_api/gpt-6.2-sol"]);

    // Single-model chain (no unpaused fallback) still runs under rule 3A, and success does NOT unlock the quota guard.
    const calledSolo: string[] = [];
    const resSolo = await runLlmCandidates({
      candidates: ["prv_agy/gemini-4-neon"],
      pauses: { record: pauses, modelOf: (c) => c },
      attempt: async (c) => {
        calledSolo.push(c);
        return `ok:${c}`;
      }
    });
    expect(resSolo).toBe("ok:prv_agy/gemini-4-neon");
    expect(calledSolo).toEqual(["prv_agy/gemini-4-neon"]);
    expect(pauses.blockedUntil("prv_agy/gemini-4-neon")).not.toBeNull();
    expect(pauses.quotaGuardedRefs()).toEqual(["prv_agy/gemini-4-neon"]);
  });

  test("QuotaPauseUnlocker polls quota-guarded providers and clearProvider does not prematurely unlock quota guards", async () => {
    const pauses = new ModelPauses();
    const cfg = makeConfig({
      prv_agy: {
        name: "agy",
        type: "acp",
        baseURL: "",
        apiKey: "",
        acp: { preset: "agy", command: "agy", args: [] },
        quotaPauseBelowPercent: 20,
        models: [{ id: "gemini-4-neon", input: ["text"] }]
      }
    });

    let currentPct = 14;
    let fetches = 0;
    const guard = createQuotaGuard({
      modelPauses: pauses,
      config: () => cfg,
      getCachedQuotas: async () => []
    });

    const makeEntry = (pct: number): AcpProviderQuotaEntry => ({
      providerId: "prv_agy",
      providerName: "agy",
      status: "ok",
      groupName: "Gemini Models",
      buckets: [
        { id: "weekly", name: "Weekly limit", window: "weekly", remainingFraction: pct / 100, remainingPercent: pct, resetAt: null }
      ],
      fetchedAt: new Date().toISOString(),
      cached: false
    });

    const unlocker = createQuotaPauseUnlocker({
      modelPauses: pauses,
      config: () => cfg,
      fetchQuotaEntry: async () => {
        fetches += 1;
        const entry = makeEntry(currentPct);
        guard.reconcileProvider("prv_agy", entry);
        return entry;
      }
    });

    guard.reconcileProvider("prv_agy", makeEntry(14));
    expect(pauses.quotaGuardedRefs()).toEqual(["prv_agy/gemini-4-neon"]);

    // Simulate a 429 pause clearing while quota rises from 14% -> 18% (still < 20% threshold).
    await unlocker.probeNow();
    currentPct = 18;
    await unlocker.probeNow();
    expect(fetches).toBe(2);
    expect(pauses.quotaGuardedRefs()).toEqual(["prv_agy/gemini-4-neon"]);

    // Once quota resets to 100%, probeNow -> reconcileProvider unlocks cleanly.
    currentPct = 100;
    await unlocker.probeNow();
    expect(pauses.quotaGuardedRefs()).toEqual([]);

    // No active quota pauses left -> subsequent probeNow makes zero upstream fetches.
    const beforeIdle = fetches;
    await unlocker.probeNow();
    expect(fetches).toBe(beforeIdle);
  });

  test("evaluateQuotaViolation uses latest resetAt across multiple violating buckets and Activity status exposes quotaGuarded", () => {
    const now = Date.parse("2026-12-18T04:00:00.000Z");
    const violation = evaluateQuotaViolation(
      [
        { id: "5h", name: "5-hour limit", window: "5h", remainingFraction: 0.08, remainingPercent: 8, resetAt: "2026-12-18T07:00:00.000Z" },
        { id: "7d", name: "Weekly limit", window: "weekly", remainingFraction: 0.14, remainingPercent: 14, resetAt: "2026-12-20T00:00:00.000Z" }
      ],
      20,
      now
    );
    expect(violation?.lowest.id).toBe("5h");
    expect(violation?.resetUntilMs).toBe(Date.parse("2026-12-20T00:00:00.000Z"));

    const pauses = new ModelPauses({ now: () => now });
    const env = freshStoresEnv("md-quota-guard-status-");
    const failoverStore = new FailoverEventStore(env.store.db);
    pauses.onEvent((ev) => failoverStore.recordPauseEvent(ev, (ref) => ref));
    pauses.setQuotaGuard("prv_agy/gemini-4-neon", {
      until: violation!.resetUntilMs,
      reason: "5-hour limit 8% < 20% (account default)"
    });
    const cfg = makeConfig({
      prv_agy: {
        name: "agy",
        type: "acp",
        baseURL: "",
        apiKey: "",
        acp: { preset: "agy", command: "agy", args: [] },
        quotaPauseBelowPercent: 20,
        models: [{ id: "gemini-4-neon", input: ["text"] }]
      }
    });
    const statuses = buildModelStatusList({
      config: cfg,
      modelPauses: pauses,
      resolveProviderName: (id) => (id === "prv_agy" ? "agy" : (id ?? ""))
    });
    expect(statuses[0]).toMatchObject({
      ref: "prv_agy/gemini-4-neon",
      status: "paused",
      kind: "quota",
      quotaGuarded: true,
      quotaProbing: true,
      pausedUntil: "2026-12-20T00:00:00.000Z"
    });
    const history = failoverStore.list({ days: 7, limit: 10 });
    expect(history.events[0]?.detail).toContain("quota threshold");
  });

  test("applySingleProviderPatch validates, preserves, and strips quotaPauseBelowPercent by provider capability", () => {
    const cindyPatched = applySingleProviderPatch(
      {},
      {
        type: "cindy",
        quotaPauseBelowPercent: 20,
        models: [
          { id: "opus", input: ["text"] },
          { id: "sonnet", input: ["text"], quotaPauseBelowPercent: 10 },
          { id: "flash", input: ["text"], quotaPauseBelowPercent: 0 }
        ]
      },
      "models.providers.cindy"
    );
    expect(cindyPatched.quotaPauseBelowPercent).toBe(20);
    expect((cindyPatched.models as Array<Record<string, unknown>>).map((m) => m.quotaPauseBelowPercent)).toEqual([undefined, 10, 0]);

    // Clearing provider threshold with null removes it.
    const cleared = applySingleProviderPatch(cindyPatched, { quotaPauseBelowPercent: null }, "models.providers.cindy");
    expect(cleared.quotaPauseBelowPercent).toBeUndefined();

    // Non-quota providers strip both provider and model thresholds silently.
    const openaiPatched = applySingleProviderPatch(
      {},
      {
        type: "openai",
        quotaPauseBelowPercent: 20,
        models: [{ id: "gpt-5", input: ["text"], quotaPauseBelowPercent: 15 }]
      },
      "models.providers.openai"
    );
    expect(openaiPatched.quotaPauseBelowPercent).toBeUndefined();
    expect((openaiPatched.models as Array<Record<string, unknown>>)[0]!.quotaPauseBelowPercent).toBeUndefined();

    // Out-of-range values reject cleanly.
    expect(() =>
      applySingleProviderPatch({}, { type: "cindy", quotaPauseBelowPercent: 0 }, "models.providers.cindy")
    ).toThrow(/whole number from 1 to 99/);
    expect(() =>
      applySingleProviderPatch(
        {},
        { type: "cindy", models: [{ id: "opus", input: ["text"], quotaPauseBelowPercent: 100 }] },
        "models.providers.cindy"
      )
    ).toThrow(/whole number from 0 to 99/);
  });

  test("ProviderStore SQLite round-trip and rename preserve provider and model quotaPauseBelowPercent", () => {
    const env = freshStoresEnv("md-quota-store-");
    const store = new ProviderStore(env.store.db);
    const created = store.create({
      id: "prv_cindy_rt",
      name: "Cindy",
      type: "cindy",
      config: {
        baseURL: "",
        apiKey: "",
        quotaPauseBelowPercent: 20,
        models: [
          { id: "opus", input: ["text"] },
          { id: "sonnet", input: ["text"], quotaPauseBelowPercent: 10 },
          { id: "flash", input: ["text"], quotaPauseBelowPercent: 0 }
        ]
      }
    });
    expect(created.config.quotaPauseBelowPercent).toBe(20);
    expect(store.toConfigRecord().prv_cindy_rt?.quotaPauseBelowPercent).toBe(20);
    expect(store.toConfigRecord().prv_cindy_rt?.models.map((m) => m.quotaPauseBelowPercent)).toEqual([undefined, 10, 0]);

    // Rename must not strip provider-level quotaPauseBelowPercent.
    const renamed = store.rename("prv_cindy_rt", "Cindy Work");
    expect(renamed.config.quotaPauseBelowPercent).toBe(20);
    expect(store.toConfigRecord().prv_cindy_rt?.quotaPauseBelowPercent).toBe(20);
  });

  test("SettingsService.getCindyBalance publishes fresh snapshot into quota cache and triggers onQuotaUpdated for QuotaGuard", async () => {
    const env = freshStoresEnv("md-quota-cindy-balance-");
    const providerStore = new ProviderStore(env.store.db);
    const appSettingsStore = new AppSettingsStore(env.store.db);
    providerStore.create({
      id: "prv_cindy",
      name: "Cindy",
      type: "cindy",
      config: {
        baseURL: "",
        apiKey: "",
        quotaPauseBelowPercent: 20,
        models: [{ id: "opus", input: ["text"] }]
      }
    });

    const pauses = new ModelPauses();
    const cfg = makeConfig({
      prv_cindy: {
        name: "Cindy",
        type: "cindy",
        baseURL: "",
        apiKey: "",
        quotaPauseBelowPercent: 20,
        models: [{ id: "opus", input: ["text"] }]
      }
    });
    let dailySpend = 100; // 100 / 1500 -> ~93% left
    const updatedEntries: AcpProviderQuotaEntry[] = [];
    const cindyAuthStore = {
      read: () => ({
        profiles: {
          "prv_cindy:default": {
            realm: "cn" as const,
            deviceId: "dev_1",
            accessToken: "tok_1",
            refreshToken: "ref_1",
            membership: { id: "org_1", kind: "org" as const, displayName: "Demo Org" }
          }
        }
      }),
      write: () => {}
    };
    const settingsService = new SettingsService({
      db: env.store.db,
      providerStore,
      appSettingsStore,
      cindyAuthStore: cindyAuthStore as never,
      reloadConfig: () => cfg,
      onQuotaUpdated: (entry) => {
        updatedEntries.push(entry);
        if (entry.providerId) guard.reconcileProvider(entry.providerId, entry);
      },
      fetchCindyBalance: async () => ({
        kind: "org",
        unlimited: false,
        spend: dailySpend,
        maxBudget: 10000,
        currency: "CNY",
        budgetResetAt: "2027-01-01T00:00:00.000Z",
        todaySpend: dailySpend,
        dailyLimitEnabled: true
      })
    });
    const guard = createQuotaGuard({
      modelPauses: pauses,
      config: () => cfg,
      getCachedQuotas: async () => (await settingsService.listAcpQuotas({ cachedOnly: true })).providers
    });

    // Initial quota fetch caches ~93% remaining -> active.
    await settingsService.listAcpQuotas({ providerName: "prv_cindy", refresh: true });
    expect(pauses.blockedUntil("prv_cindy/opus")).toBeNull();

    // Balance card refreshes and sees daily spend at 1350 / 1500 (10% left < 20%):
    // must update cached snapshot AND notify onQuotaUpdated so QuotaGuard pauses immediately.
    dailySpend = 1350;
    await settingsService.getCindyBalance("prv_cindy");
    expect(pauses.blockedUntil("prv_cindy/opus")).not.toBeNull();
    const cached = await settingsService.listAcpQuotas({ providerName: "prv_cindy", cachedOnly: true });
    expect(cached.providers[0]?.status).toBe("ok");
    if (cached.providers[0]?.status === "ok") {
      expect(cached.providers[0].buckets.find((b) => b.id === "cindy-daily")?.remainingPercent).toBe(10);
    }
    expect(updatedEntries.length).toBeGreaterThanOrEqual(2);
  });

  test("concurrent getCindyBalance and listAcpQuotas coalesce onto one single-flight upstream fetch", async () => {
    const env = freshStoresEnv("md-quota-cindy-coalesce-");
    const providerStore = new ProviderStore(env.store.db);
    const appSettingsStore = new AppSettingsStore(env.store.db);
    providerStore.create({
      id: "prv_cindy",
      name: "Cindy",
      type: "cindy",
      config: {
        baseURL: "",
        apiKey: "",
        quotaPauseBelowPercent: 20,
        models: [{ id: "opus", input: ["text"] }]
      }
    });

    const pauses = new ModelPauses();
    const cfg = makeConfig({
      prv_cindy: {
        name: "Cindy",
        type: "cindy",
        baseURL: "",
        apiKey: "",
        quotaPauseBelowPercent: 20,
        models: [{ id: "opus", input: ["text"] }]
      }
    });
    const cindyAuthStore = {
      read: () => ({
        profiles: {
          "prv_cindy:default": {
            realm: "cn" as const,
            deviceId: "dev_1",
            accessToken: "tok_1",
            refreshToken: "ref_1",
            membership: { id: "org_1", kind: "org" as const, displayName: "Demo Org" }
          }
        }
      }),
      write: () => {}
    };
    let fetchCount = 0;
    let resolveFetch!: (value: {
      kind: "org";
      unlimited: false;
      spend: number;
      maxBudget: number;
      currency: "CNY";
      budgetResetAt: null;
      todaySpend: null;
      dailyLimitEnabled: false;
    }) => void;
    const settingsService = new SettingsService({
      db: env.store.db,
      providerStore,
      appSettingsStore,
      cindyAuthStore: cindyAuthStore as never,
      reloadConfig: () => cfg,
      onQuotaUpdated: (entry) => {
        if (entry.providerId) guard.reconcileProvider(entry.providerId, entry);
      },
      fetchCindyBalance: () => {
        fetchCount += 1;
        return new Promise((resolve) => {
          resolveFetch = resolve;
        });
      }
    });
    const guard = createQuotaGuard({
      modelPauses: pauses,
      config: () => cfg,
      getCachedQuotas: async () => (await settingsService.listAcpQuotas({ cachedOnly: true })).providers
    });

    const pBalance = settingsService.getCindyBalance("prv_cindy");
    const pList = settingsService.listAcpQuotas({ providerName: "prv_cindy", refresh: true });
    expect(fetchCount).toBe(1);

    resolveFetch({
      kind: "org",
      unlimited: false,
      spend: 9000,
      maxBudget: 10000,
      currency: "CNY",
      budgetResetAt: null,
      todaySpend: null,
      dailyLimitEnabled: false
    });
    const [balRes, listRes] = await Promise.all([pBalance, pList]);
    expect(balRes.balance.kind).toBe("org");
    expect(listRes.providers[0]?.status).toBe("ok");
    expect(pauses.quotaGuardedRefs()).toEqual(["prv_cindy/opus"]);
  });
});
