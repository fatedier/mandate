import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type { AcpProviderQuotaEntry } from "../src/shared/api-contracts.js";
import { MandateStore } from "../src/server/app/store.js";
import { fetchAcpQuota, parseAgyUsageJson, type AgyQuotaSpawner } from "../src/server/modules/acp/acp-quota.js";
import { saveCindyAuthProfile, type CindyAuthStoreFile } from "../src/server/modules/cindy/cindy-auth-store.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMemoryConfigStore(initial: Record<string, unknown>) {
  let data = structuredClone(initial);
  return {
    read: () => structuredClone(data),
    write: (next: Record<string, unknown>) => {
      data = structuredClone(next);
    }
  };
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_AGY_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.6954,
              reset_time: "2026-12-08T06:12:44Z"
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.7103,
              reset_time: "2026-12-02T13:09:22Z"
            }
          ]
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.5,
              reset_time: "2026-12-08T03:21:27Z"
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z"
            }
          ]
        }
      ]
    }
  }
});

describe("ACP agy quota parser, CLI runner, caching, and ThreadModels flag", () => {
  test("parseAgyUsageJson extracts only Gemini Models, sorts 5h before weekly, and drops epoch resets", () => {
    const parsed = parseAgyUsageJson(`Fetching usage...\n${SAMPLE_AGY_JSON}\n`);
    expect(parsed.groupName).toBe("Gemini Models");
    expect(parsed.buckets.map((b) => [b.id, b.window, b.remainingPercent])).toEqual([
      ["gemini-5h", "5h", 71],
      ["gemini-weekly", "weekly", 70]
    ]);
    expect(parsed.buckets[0]?.resetAt).toBe("2026-12-02T13:09:22.000Z");

    const epochOnly = parseAgyUsageJson(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 1,
                    reset_time: "1970-01-01T00:00:00Z"
                  }
                ]
              }
            ]
          }
        }
      })
    );
    expect(epochOnly.buckets[0]?.remainingPercent).toBe(100);
    expect(epochOnly.buckets[0]?.resetAt).toBeNull();

    expect(() => parseAgyUsageJson(JSON.stringify({ status: "ERROR", error: "not logged in" }))).toThrow(
      /ERROR.*not logged in/
    );
    expect(() =>
      parseAgyUsageJson(
        JSON.stringify({
          status: "SUCCESS",
          command: { name: "usage", data: { groups: [{ name: "Claude and GPT models", buckets: [] }] } }
        })
      )
    ).toThrow(/Gemini quota group not found/);
  });

  test("fetchAcpQuota retries once on transient CLI error, surfaces error after 2 failures, and skips retry on ENOENT", async () => {
    const cfg = { preset: "agy" as const, command: "agy", args: ["acp"] };

    // Transient failure on attempt 1 recovers on attempt 2.
    let attempts = 0;
    const flakySpawner: AgyQuotaSpawner = () => {
      attempts += 1;
      const emitter = new EventEmitter();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      queueMicrotask(() => {
        if (attempts === 1) {
          stdout.end();
          stderr.end("temporary network hiccup\n");
          emitter.emit("close", 1);
        } else {
          stdout.end(`${SAMPLE_AGY_JSON}\n`);
          stderr.end();
          emitter.emit("close", 0);
        }
      });
      return Object.assign(emitter, { stdout, stderr, kill: () => true });
    };
    const recovered = await fetchAcpQuota(cfg, { spawner: flakySpawner, retryDelayMs: 0 });
    expect(attempts).toBe(2);
    expect(recovered.groupName).toBe("Gemini Models");

    // Two consecutive failures stop after 1 retry (2 total attempts) and reject with the retry's error.
    let failAttempts = 0;
    const alwaysFailSpawner: AgyQuotaSpawner = () => {
      failAttempts += 1;
      const emitter = new EventEmitter();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      queueMicrotask(() => {
        stdout.end();
        stderr.end(`fail #${failAttempts}\n`);
        emitter.emit("close", 1);
      });
      return Object.assign(emitter, { stdout, stderr, kill: () => true });
    };
    await expect(fetchAcpQuota(cfg, { spawner: alwaysFailSpawner, retryDelayMs: 0 })).rejects.toThrow(/fail #2/);
    expect(failAttempts).toBe(2);

    // Non-retryable ENOENT spawn error fails immediately without retrying.
    let enoentAttempts = 0;
    const enoentSpawner: AgyQuotaSpawner = () => {
      enoentAttempts += 1;
      const emitter = new EventEmitter();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      queueMicrotask(() => {
        const err = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
        emitter.emit("error", err);
      });
      return Object.assign(emitter, { stdout, stderr, kill: () => true });
    };
    await expect(fetchAcpQuota(cfg, { spawner: enoentSpawner, retryDelayMs: 0 })).rejects.toThrow(/ENOENT/);
    expect(enoentAttempts).toBe(1);
  });

  test("SettingsService.listAcpQuotas includes signed-in Cindy org/personal quotas, computes daily soft limit, and skips signed-out Cindy", async () => {
    const configStore = createMemoryConfigStore({
      models: {
        default: { model: "cindy-org/claude-opus-5-5" },
        providers: {
          "cindy-org": { type: "cindy", name: "Cindy Org", models: [{ id: "claude-opus-5-5" }] },
          "cindy-personal": { type: "cindy", name: "Cindy Personal", models: [{ id: "claude-sonnet-5-5" }] },
          "cindy-out": { type: "cindy", name: "Cindy Signed Out", models: [{ id: "claude-haiku-5-5" }] }
        }
      }
    });
    const cindyAuthStore = createMemoryConfigStore({}) as unknown as {
      read: () => CindyAuthStoreFile;
      write: (next: CindyAuthStoreFile) => void;
    };
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const jwt = `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
    saveCindyAuthProfile(
      "cindy-org",
      {
        realm: "cn",
        deviceId: "dev-1",
        accessToken: jwt,
        refreshToken: "rt-1",
        membership: { id: "m-org", kind: "org", displayName: "Alex", orgId: "o1", orgName: "Acme Corp" }
      },
      cindyAuthStore
    );
    saveCindyAuthProfile(
      "cindy-personal",
      {
        realm: "cn",
        deviceId: "dev-2",
        accessToken: jwt,
        refreshToken: "rt-2",
        membership: { id: "m-p", kind: "personal", displayName: "Alex" }
      },
      cindyAuthStore
    );

    const calls: string[] = [];
    const service = new SettingsService({
      configStore,
      cindyAuthStore,
      fetchCindyBalance: async (name) => {
        calls.push(name);
        if (name === "cindy-org") {
          return {
            kind: "org",
            unlimited: false,
            spend: 927.41,
            maxBudget: 35000,
            currency: "CNY",
            budgetResetAt: "2027-01-01T00:00:00.000Z",
            todaySpend: 378.34,
            dailyLimitEnabled: true,
            orgName: "Acme Corp"
          };
        }
        return {
          kind: "personal",
          available: "128.5",
          planCredits: "100",
          purchasedCredits: "28.5",
          promotionalCredits: "0",
          accountTier: "pro",
          observedAt: "2026-12-11T00:00:00.000Z"
        };
      }
    });

    const first = await service.listAcpQuotas();
    expect(calls.sort()).toEqual(["cindy-org", "cindy-personal"]);
    expect(first.providers.map((p) => p.providerId)).toEqual(["cindy-org", "cindy-personal"]);

    const orgEntry = first.providers[0]!;
    expect(orgEntry.status).toBe("ok");
    if (orgEntry.status === "ok") {
      expect(orgEntry.groupName).toBe("Cindy organization");
      // Daily soft limit = (35000 / 30) * 4.5 = 5250 -> (5250 - 378.34) / 5250 = 92.79% -> 93%
      // Monthly = (35000 - 927.41) / 35000 = 97.35% -> 97%
      expect(orgEntry.buckets.map((b) => [b.window, b.remainingPercent])).toEqual([
        ["daily", 93],
        ["monthly", 97]
      ]);
      expect(orgEntry.balance?.kind).toBe("org");
    }

    const personalEntry = first.providers[1]!;
    expect(personalEntry.status).toBe("ok");
    if (personalEntry.status === "ok") {
      expect(personalEntry.buckets).toEqual([]);
      expect(personalEntry.balance?.kind).toBe("personal");
    }

    // Second call uses the 2-minute TTL cache.
    const second = await service.listAcpQuotas();
    expect(calls).toHaveLength(2);
    expect(second.providers.every((p) => p.status === "ok" && p.cached)).toBe(true);
  });

  test("listAcpQuotas bounds multi-provider concurrency, emits progressive onQuotaUpdated, and noteProviderActivity refreshes only the active provider with cooldown", async () => {
    const dir = makeTempDir("mandate-quota-bounded-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());

    const configStore = createMemoryConfigStore({
      models: {
        providers: {
          agy1: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d1" }, models: [{ id: "gemini-3-pro" }] },
          agy2: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d2" }, models: [{ id: "gemini-3-pro" }] },
          agy3: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d3" }, models: [{ id: "gemini-3-pro" }] },
          agy4: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d4" }, models: [{ id: "gemini-3-pro" }] },
          plain: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] }
        }
      }
    });

    let active = 0;
    let maxActive = 0;
    const fetchedDirs: string[] = [];
    const emitted: string[] = [];
    const service = new SettingsService({
      db: store.db,
      configStore,
      quotaRefreshConcurrency: 2,
      quotaAutoRefreshCooldownMs: 60_000,
      quotaForceRefreshDebounceMs: 10_000,
      onQuotaUpdated: (entry) => {
        emitted.push(entry.providerId ?? entry.providerName);
      },
      fetchAgyQuota: async (acp) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        fetchedDirs.push(acp.appDataDir ?? "");
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return {
          groupName: "Gemini Models",
          buckets: [{ id: "b1", name: "5h", window: "5h", remainingFraction: 0.9, remainingPercent: 90, resetAt: null }]
        };
      }
    });

    const all = await service.listAcpQuotas({ refresh: true });
    expect(all.providers.map((p) => p.providerId)).toEqual(["agy1", "agy2", "agy3", "agy4"]);
    expect(maxActive).toBe(2);
    expect(emitted.length).toBe(4);

    // noteProviderActivity skips non-quota providers and skips agy1 while inside the cooldown window.
    expect(await service.noteProviderActivity("plain")).toBe(false);
    expect(await service.noteProviderActivity("agy1")).toBe(false);
    expect(fetchedDirs.length).toBe(4);

    // Forced refresh (e.g. quota pause) bypasses the 5m cooldown for only that single provider, then obeys burst debounce.
    expect(await service.noteProviderActivity("agy2", { force: true })).toBe(true);
    expect(fetchedDirs).toEqual(["d1", "d2", "d3", "d4", "d2"]);
    expect(await service.noteProviderActivity("agy2", { force: true })).toBe(false);
    expect(fetchedDirs.length).toBe(5);

    // LlmCallStore.onCallFinished delivers providerId when a recorded call completes.
    const finishedProviders: string[] = [];
    const off = store.onLlmCallFinished(({ providerId }) => finishedProviders.push(providerId));
    const started = store.startLlmCall({
      purpose: "manager_turn",
      scopeType: "thread",
      scopeId: "thr_1",
      provider: "acp",
      providerId: "agy3",
      providerName: "agy3",
      model: "m1",
      baseURL: "",
      apiMode: "acp"
    });
    store.finishLlmCall(started.id, { status: "succeeded" });
    off();
    expect(finishedProviders).toEqual(["agy3"]);
  });

  test("regression: mid-batch config change skips queued targets and failed refresh is never bypassed by cachedOnly hydration", async () => {
    const dir = makeTempDir("mandate-quota-regressions-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());

    const configStore = createMemoryConfigStore({
      models: {
        providers: {
          agy1: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d1" }, models: [{ id: "gemini-3-pro" }] },
          agy2: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d2" }, models: [{ id: "gemini-3-pro" }] },
          agy3: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d3" }, models: [{ id: "gemini-3-pro" }] }
        }
      }
    });

    // 1. Mid-batch config change skips queued agy3 (no fetch, no SQLite write, no SSE emit).
    let releaseBatch!: () => void;
    const batchGate = new Promise<void>((r) => {
      releaseBatch = r;
    });
    const fetchedDirs: string[] = [];
    const emitted: string[] = [];
    const svc = new SettingsService({
      db: store.db,
      configStore,
      quotaRefreshConcurrency: 2,
      onQuotaUpdated: (entry) => emitted.push(entry.providerId ?? entry.providerName),
      fetchAgyQuota: async (acp) => {
        fetchedDirs.push(acp.appDataDir ?? "");
        if (acp.appDataDir === "d1" || acp.appDataDir === "d2") {
          await batchGate;
        }
        return {
          groupName: "Gemini Models",
          buckets: [{ id: "b1", name: "5h", window: "5h", remainingFraction: 0.75, remainingPercent: 75, resetAt: null }]
        };
      }
    });

    const pendingBatch = svc.listAcpQuotas({ refresh: true });
    // Wait until workers pick up d1 and d2 while d3 is still queued.
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchedDirs.sort()).toEqual(["d1", "d2"]);

    // Remove agy3 via updateConfig while d1/d2 are in flight.
    svc.updateConfig({
      models: {
        providers: {
          agy1: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d1" }, models: [{ id: "gemini-3-pro" }] },
          agy2: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d2" }, models: [{ id: "gemini-3-pro" }] }
        }
      }
    });
    releaseBatch();
    await pendingBatch;

    expect(fetchedDirs).not.toContain("d3");
    expect(emitted).toEqual([]);
    const persistedIds = store.db.prepare("select provider_id from provider_quota_snapshots").all() as Array<{ provider_id: string }>;
    expect(persistedIds.map((r) => r.provider_id)).not.toContain("agy3");

    // 2. Failed refresh -> cachedOnly read (hydrating old SQLite snapshot) -> default query still retries upstream.
    let failNow = false;
    let calls = 0;
    const svc2 = new SettingsService({
      db: store.db,
      configStore: createMemoryConfigStore({
        models: {
          providers: {
            agy1: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d1" }, models: [{ id: "gemini-3-pro" }] }
          }
        }
      }),
      fetchAgyQuota: async () => {
        calls += 1;
        if (failNow) throw new Error("upstream 503");
        return {
          groupName: "Gemini Models",
          buckets: [{ id: "b1", name: "5h", window: "5h", remainingFraction: calls === 1 ? 0.8 : 0.65, remainingPercent: calls === 1 ? 80 : 65, resetAt: null }]
        };
      }
    });

    const ok1 = await svc2.listAcpQuotas({ refresh: true });
    expect(ok1.providers[0]?.status).toBe("ok");
    expect(calls).toBe(1);

    failNow = true;
    const errRes = await svc2.listAcpQuotas({ refresh: true });
    expect(errRes.providers[0]?.status).toBe("error");
    expect(calls).toBe(2);

    // cachedOnly hydrates the older SQLite snapshot for UI continuity without calling upstream.
    const cachedView = await svc2.listAcpQuotas({ cachedOnly: true });
    expect(calls).toBe(2);
    expect(cachedView.providers[0]?.status).toBe("ok");

    // Subsequent default (non-cachedOnly) query MUST still honor failedQuotaKeys and retry upstream.
    failNow = false;
    const retried = await svc2.listAcpQuotas();
    expect(calls).toBe(3);
    expect(retried.providers[0]?.status).toBe("ok");
    if (retried.providers[0]?.status === "ok") {
      expect(retried.providers[0].buckets[0]?.remainingPercent).toBe(65);
    }

    // 3. noteProviderActivity never rejects even if configStore.read() throws.
    const brokenSvc = new SettingsService({
      configStore: {
        read: () => {
          throw new Error("corrupt config.json");
        },
        write: () => {}
      }
    });
    expect(await brokenSvc.noteProviderActivity("agy1")).toBe(false);
  });

  test("listAcpQuotas({ refreshStale: true }) refreshes only unfetched, >=1h stale, or crossed-resetAt targets and preserves cached snapshots on silent errors", async () => {
    const dir = makeTempDir("md-acp-quota-stale-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());

    let clockMs = Date.parse("2026-12-14T10:00:00.000Z");
    const fetchedOrder: string[] = [];
    const sseEvents: AcpProviderQuotaEntry[] = [];
    const failDirs = new Set<string>();
    const nextResetAt: Record<string, string | null> = {
      d1: "2026-12-14T10:30:00.000Z", // crosses at 10:30 (before 1h stale!)
      d2: "2026-12-14T15:00:00.000Z"  // future reset, only hits 1h stale at 11:00
    };
    const nextPercent: Record<string, number> = { d1: 40, d2: 80 };

    const svc = new SettingsService({
      db: store.db,
      now: () => clockMs,
      onQuotaUpdated: (entry) => sseEvents.push(entry),
      configStore: createMemoryConfigStore({
        models: {
          providers: {
            agy1: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d1" }, models: [{ id: "gemini-3-pro" }] },
            agy2: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "d2" }, models: [{ id: "gemini-3-pro" }] }
          }
        }
      }),
      fetchAgyQuota: async (acp) => {
        const key = acp.appDataDir ?? "unknown";
        fetchedOrder.push(key);
        if (failDirs.has(key)) throw new Error(`transient error for ${key}`);
        const pct = nextPercent[key] ?? 50;
        return {
          groupName: "Gemini Models",
          buckets: [
            { id: `${key}-5h`, name: "5h", window: "5h", remainingFraction: pct / 100, remainingPercent: pct, resetAt: nextResetAt[key] ?? null }
          ]
        };
      }
    });

    // 1. Cold start (both unfetched): refreshStale fetches both.
    const cold = await svc.listAcpQuotas({ refreshStale: true });
    expect(fetchedOrder).toEqual(["d1", "d2"]);
    expect(cold.providers.map((p) => (p.status === "ok" ? p.buckets[0]?.remainingPercent : p.status))).toEqual([40, 80]);

    // 2. 10 minutes later (10:10): neither is >=1h old and neither crossed resetAt -> 0 upstream calls.
    clockMs = Date.parse("2026-12-14T10:10:00.000Z");
    fetchedOrder.length = 0;
    const stillFresh = await svc.listAcpQuotas({ refreshStale: true });
    expect(fetchedOrder).toEqual([]);
    expect(stillFresh.providers.map((p) => (p.status === "ok" ? p.buckets[0]?.remainingPercent : p.status))).toEqual([40, 80]);

    // 3. At 10:31: agy1 crossed resetAt (10:30), agy2 is still fresh -> ONLY agy1 refreshes.
    clockMs = Date.parse("2026-12-14T10:31:00.000Z");
    nextPercent.d1 = 100;
    nextResetAt.d1 = "2026-12-14T10:30:00.000Z"; // upstream reports already-past resetAt (<= fetchedAt)
    const afterReset = await svc.listAcpQuotas({ refreshStale: true });
    expect(fetchedOrder).toEqual(["d1"]);
    expect(afterReset.providers.map((p) => (p.status === "ok" ? p.buckets[0]?.remainingPercent : p.status))).toEqual([100, 80]);

    // 4. At 10:35: agy1's resetAt (10:30) was already <= fetchedAt (10:31) -> does NOT spin!
    clockMs = Date.parse("2026-12-14T10:35:00.000Z");
    fetchedOrder.length = 0;
    await svc.listAcpQuotas({ refreshStale: true });
    expect(fetchedOrder).toEqual([]);

    // 5. At 11:01: agy2 is >=1h stale (fetched at 10:00), agy1 is only 30m old -> ONLY agy2 refreshes.
    // Simulate transient error on agy2: old "ok" (80%) is preserved, NO error SSE emitted, 15m backoff applies.
    clockMs = Date.parse("2026-12-14T11:01:00.000Z");
    failDirs.add("d2");
    sseEvents.length = 0;
    const onErr = await svc.listAcpQuotas({ refreshStale: true });
    expect(fetchedOrder).toEqual(["d2"]);
    expect(onErr.providers[1]?.status).toBe("ok");
    if (onErr.providers[1]?.status === "ok") {
      expect(onErr.providers[1].buckets[0]?.remainingPercent).toBe(80);
    }
    expect(sseEvents.some((e) => e.status === "error")).toBe(false);

    // 5 minutes later (11:06): still within 15m error backoff -> agy2 is NOT retried yet.
    clockMs = Date.parse("2026-12-14T11:06:00.000Z");
    fetchedOrder.length = 0;
    await svc.listAcpQuotas({ refreshStale: true });
    expect(fetchedOrder).toEqual([]);

    // 16 minutes after failure (11:17): backoff elapsed -> agy2 retries and recovers!
    clockMs = Date.parse("2026-12-14T11:17:00.000Z");
    failDirs.delete("d2");
    nextPercent.d2 = 62;
    const recovered = await svc.listAcpQuotas({ refreshStale: true });
    expect(fetchedOrder).toEqual(["d2"]);
    expect(recovered.providers[1]?.status).toBe("ok");
    if (recovered.providers[1]?.status === "ok") {
      expect(recovered.providers[1].buckets[0]?.remainingPercent).toBe(62);
    }

    // 6. Overlapping refreshStale batches coalesce so upstream concurrency never exceeds the limit.
    let activeFetches = 0;
    let maxActiveFetches = 0;
    const svc4 = new SettingsService({
      db: store.db,
      quotaRefreshConcurrency: 2,
      configStore: createMemoryConfigStore({
        models: {
          providers: {
            p1: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "c1" }, models: [{ id: "gemini-3-pro" }] },
            p2: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "c2" }, models: [{ id: "gemini-3-pro" }] },
            p3: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "c3" }, models: [{ id: "gemini-3-pro" }] },
            p4: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "c4" }, models: [{ id: "gemini-3-pro" }] }
          }
        }
      }),
      fetchAgyQuota: async (acp) => {
        activeFetches += 1;
        maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
        await new Promise((r) => setTimeout(r, 15));
        activeFetches -= 1;
        return {
          groupName: "Gemini Models",
          buckets: [{ id: `${acp.appDataDir}-5h`, name: "5h", window: "5h", remainingFraction: 0.9, remainingPercent: 90, resetAt: null }]
        };
      }
    });
    const [b1, b2] = await Promise.all([
      svc4.listAcpQuotas({ refreshStale: true }),
      svc4.listAcpQuotas({ refreshStale: true })
    ]);
    expect(maxActiveFetches).toBeLessThanOrEqual(2);
    expect(b1.providers).toHaveLength(4);
    expect(b2.providers).toHaveLength(4);
  });

  test("listAcpQuotas orders Local agent CLIs before API & subscriptions and respects providerOrder within each group", async () => {
    const cindyAuthStore = createMemoryConfigStore({}) as unknown as {
      read: () => CindyAuthStoreFile;
      write: (next: CindyAuthStoreFile) => void;
    };
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const jwt = `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
    for (const id of ["cindy-a", "cindy-b"]) {
      saveCindyAuthProfile(
        id,
        {
          realm: "cn",
          deviceId: `dev-${id}`,
          accessToken: jwt,
          refreshToken: `rt-${id}`,
          membership: { id: `m-${id}`, kind: "personal", displayName: "Alex" }
        },
        cindyAuthStore
      );
    }

    const configStore = createMemoryConfigStore({
      models: {
        // Interleaved raw order: cindy appears before grok, and providerOrder reverses each group.
        providerOrder: ["cindy-b", "grok-1", "cindy-a", "agy-1"],
        providers: {
          "cindy-a": { type: "cindy", name: "Cindy A", models: [{ id: "claude-sonnet-5-5" }] },
          "agy-1": { type: "acp", name: "Agy", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "o1" }, models: [{ id: "gemini-3-pro" }] },
          "cindy-b": { type: "cindy", name: "Cindy B", models: [{ id: "claude-opus-5-5" }] },
          "grok-1": { type: "acp", name: "Grok", acp: { preset: "grok", command: "grok", args: ["acp"] }, models: [{ id: "grok-4" }] }
        }
      }
    });

    const svc = new SettingsService({
      configStore,
      cindyAuthStore
    });

    const cached = await svc.listAcpQuotas({ cachedOnly: true });
    expect(cached.providers.map((p) => p.providerId)).toEqual(["grok-1", "agy-1", "cindy-b", "cindy-a"]);
  });
});
