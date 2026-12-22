import { expect, test } from "bun:test";
import type { Config } from "../src/server/config/types.js";
import type { AcpQuotaSnapshot } from "../src/server/modules/acp/acp-quota.js";
import type { CindyBalanceDto } from "../src/shared/api/settings.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import { isQuotaLlmError } from "../src/server/modules/llm/retry-policy.js";
import { pauseKindForVerdict } from "../src/server/modules/agent/fallback-judge.js";
import {
  createQuotaPauseUnlocker, summarizeAcpQuota
} from "../src/server/modules/llm/quota-pause-unlock.js";

function makeConfig(): Config {
  return {
    models: {
      providers: {
        agy: {
          type: "acp",
          baseURL: "",
          apiKey: "",
          models: ["gemini-3-pro", "gemini-3-flash"],
          acp: { preset: "agy", command: "agy", args: ["acp"] }
        },
        codex: {
          type: "acp",
          baseURL: "",
          apiKey: "",
          models: ["gpt-5.4"],
          acp: { preset: "codex", command: "codex", args: ["app-server"] }
        },
        grok: {
          type: "acp",
          baseURL: "",
          apiKey: "",
          models: ["grok-4"],
          acp: { preset: "grok", command: "grok", args: ["acp"] }
        },
        claude: {
          type: "acp",
          baseURL: "",
          apiKey: "",
          models: ["claude-sonnet-4-6"],
          acp: { preset: "claude", command: "claude", args: ["acp"] }
        },
        cindy: {
          type: "cindy",
          baseURL: "https://cindy.example.invalid",
          apiKey: "",
          proxy: "http://127.0.0.1:7890",
          models: ["claude-sonnet-4-6"]
        },
        openai: {
          type: "openai",
          baseURL: "https://api.openai.example.invalid/v1",
          apiKey: "test-key",
          models: ["gpt-5.4"]
        }
      }
    }
  } as unknown as Config;
}

function acpSnapshot(fractions: number[]): AcpQuotaSnapshot {
  return {
    groupName: "default",
    buckets: fractions.map((remainingFraction, idx) => ({
      id: `bucket-${idx}`,
      name: idx === 0 ? "5h" : "weekly",
      window: idx === 0 ? "5h" : "weekly",
      remainingFraction,
      remainingPercent: Math.round(remainingFraction * 100),
      resetAt: null
    }))
  };
}

function personalBalance(available: string): CindyBalanceDto {
  return {
    kind: "personal",
    available,
    planCredits: available,
    purchasedCredits: "0.00",
    promotionalCredits: "0.00",
    observedAt: "2026-01-01T00:00:00.000Z"
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("isQuotaLlmError identifies quota/rate-limit/credit errors and rejects outages/auth/request errors", () => {
  expect(isQuotaLlmError(Object.assign(new Error("Payment Required"), { status: 402 }))).toBe(true);
  expect(isQuotaLlmError(Object.assign(new Error("Too Many Requests"), { status: 429 }))).toBe(true);
  expect(isQuotaLlmError(new Error("RESOURCE_EXHAUSTED: daily quota exceeded"))).toBe(true);
  expect(isQuotaLlmError(new Error("Insufficient credits in credit balance"))).toBe(true);

  expect(isQuotaLlmError(Object.assign(new Error("Service Unavailable"), { status: 503 }))).toBe(false);
  expect(isQuotaLlmError(Object.assign(new Error("Unauthorized rate limit"), { status: 401 }))).toBe(false);
  expect(isQuotaLlmError(Object.assign(new Error("Forbidden"), { status: 403 }))).toBe(false);
  expect(isQuotaLlmError(Object.assign(new Error("maximum context length exceeded (rate limit)"), { status: 400 }))).toBe(false);
});

test("summarizeAcpQuota requires all buckets > 0 and rejects empty/invalid snapshots", () => {
  expect(summarizeAcpQuota(acpSnapshot([1, 0.5]))).toEqual({ depleted: false, metric: 1.5 });
  expect(summarizeAcpQuota(acpSnapshot([1, 0]))).toEqual({ depleted: true, metric: 1 });
  expect(summarizeAcpQuota(acpSnapshot([0, 0]))).toEqual({ depleted: true, metric: 0 });
  expect(summarizeAcpQuota({ groupName: "empty", buckets: [] })).toBeNull();
  expect(summarizeAcpQuota({
    groupName: "bad",
    buckets: [{ id: "b", name: "5h", window: "5h", remainingFraction: Number.NaN, remainingPercent: 0, resetAt: null }]
  })).toBeNull();
});

test("ACP quota probe unlocks early on depleted->available and waits until all buckets recover", async () => {
  const pauses = new ModelPauses();
  let snapshot = acpSnapshot([0, 0]);
  const logs: string[] = [];
  const unlocker = createQuotaPauseUnlocker({
    modelPauses: pauses,
    config: makeConfig,
    intervalMs: 60_000,
    fetchAcpQuota: async () => snapshot,
    log: (line) => logs.push(line)
  });
  unlocker.start();
  try {
    pauses.pause("agy/gemini-3-pro", { durationMs: 3_600_000, kind: "quota" });
    pauses.pause("agy/gemini-3-flash", { durationMs: 3_600_000, kind: "other" });
    // Wait for immediate baseline capture.
    await unlocker.probeNow();
    expect(pauses.pausedUntil("agy/gemini-3-pro")).not.toBeNull();

    // 5h resets to 100%, but weekly is still 0% -> must remain paused.
    snapshot = acpSnapshot([1, 0]);
    await unlocker.probeNow();
    expect(pauses.pausedUntil("agy/gemini-3-pro")).not.toBeNull();

    // Weekly also resets (> 0) -> quota-paused model unlocks, non-quota model stays paused.
    snapshot = acpSnapshot([1, 1]);
    await unlocker.probeNow();
    expect(pauses.pausedUntil("agy/gemini-3-pro")).toBeNull();
    expect(pauses.pausedUntil("agy/gemini-3-flash")).not.toBeNull();
    expect(logs.some((l) => l.includes("quota probe unlocked agy: agy/gemini-3-pro"))).toBe(true);
  } finally {
    unlocker.stop();
  }
});

test("Cindy personal top-up unlocks early; org dailyLimitEnabled never falsely unlocks", async () => {
  const pauses = new ModelPauses();
  let balance: CindyBalanceDto = personalBalance("0.01");
  const seenProxies: Array<string | undefined> = [];
  const unlocker = createQuotaPauseUnlocker({
    modelPauses: pauses,
    config: makeConfig,
    intervalMs: 60_000,
    fetchCindyBalance: async (_providerId, proxy) => {
      seenProxies.push(proxy);
      return balance;
    }
  });
  unlocker.start();
  try {
    pauses.pause("cindy/claude-sonnet-4-6", { durationMs: 3_600_000, kind: "quota" });
    await unlocker.probeNow(); // baseline = 0.01
    expect(seenProxies[0]).toBe("http://127.0.0.1:7890");
    expect(pauses.pausedUntil("cindy/claude-sonnet-4-6")).not.toBeNull();

    // Top-up arrives ($0.01 -> $20.00) -> unlocks early.
    balance = personalBalance("20.00");
    await unlocker.probeNow();
    expect(pauses.pausedUntil("cindy/claude-sonnet-4-6")).toBeNull();

    // Org account with dailyLimitEnabled returns null summary -> never unlocks early.
    balance = {
      kind: "org",
      unlimited: false,
      spend: 10,
      maxBudget: 100,
      currency: "USD",
      budgetResetAt: null,
      todaySpend: 10,
      dailyLimitEnabled: true
    };
    pauses.pause("cindy/claude-sonnet-4-6", { durationMs: 3_600_000, kind: "quota" });
    await unlocker.probeNow();
    await unlocker.probeNow();
    expect(pauses.pausedUntil("cindy/claude-sonnet-4-6")).not.toBeNull();
  } finally {
    unlocker.stop();
  }
});

test("clearModel followed by immediate re-pause drops stale baseline; clear() invalidates in-flight probes", async () => {
  const pauses = new ModelPauses();
  let snapshot = acpSnapshot([0]);
  const unlocker = createQuotaPauseUnlocker({
    modelPauses: pauses,
    config: makeConfig,
    intervalMs: 60_000,
    fetchAcpQuota: async () => snapshot
  });
  unlocker.start();
  try {
    // Pause episode 1 captures depleted baseline [0].
    pauses.pause("agy/gemini-3-pro", { durationMs: 3_600_000, kind: "quota" });
    await unlocker.probeNow();

    // User unlocks manually via clearModel; quota is now [0.99] when an RPM burst re-pauses it.
    pauses.clearModel("agy/gemini-3-pro");
    snapshot = acpSnapshot([0.99]);
    pauses.pause("agy/gemini-3-pro", { durationMs: 3_600_000, kind: "quota" });
    await unlocker.probeNow(); // captures fresh [0.99] baseline instead of comparing against old [0]

    // Next tick still sees flat [0.99] -> must stay paused!
    await unlocker.probeNow();
    expect(pauses.pausedUntil("agy/gemini-3-pro")).not.toBeNull();
  } finally {
    unlocker.stop();
  }

  // Verify modelPauses.clear() invalidates an in-flight probe even if re-paused immediately.
  const pauses2 = new ModelPauses();
  const gates: Array<ReturnType<typeof deferred<AcpQuotaSnapshot>>> = [];
  const unlocker2 = createQuotaPauseUnlocker({
    modelPauses: pauses2,
    config: makeConfig,
    intervalMs: 60_000,
    fetchAcpQuota: async () => {
      const gate = deferred<AcpQuotaSnapshot>();
      gates.push(gate);
      return gate.promise;
    }
  });
  unlocker2.start();
  try {
    pauses2.pause("agy/gemini-3-pro", { durationMs: 3_600_000, kind: "quota" });
    expect(gates.length).toBe(1);
    gates[0]!.resolve(acpSnapshot([0]));
    await unlocker2.probeNow();

    const staleTick = unlocker2.probeNow();
    expect(gates.length).toBe(2);

    // Settings save clears all pauses, then agy immediately pauses again while gate[1] is still open.
    pauses2.clear();
    pauses2.pause("agy/gemini-3-pro", { durationMs: 3_600_000, kind: "quota" });

    // Resolving the pre-clear probe with [1] must NOT unlock the post-clear pause.
    gates[1]!.resolve(acpSnapshot([1]));
    await staleTick;
    expect(pauses2.pausedUntil("agy/gemini-3-pro")).not.toBeNull();

    // Resolve the queued post-clear baseline probe cleanly before stop.
    const postClear = unlocker2.probeNow();
    expect(gates.length).toBe(3);
    gates[2]!.resolve(acpSnapshot([0.99]));
    await postClear;
    expect(pauses2.pausedUntil("agy/gemini-3-pro")).not.toBeNull();
  } finally {
    unlocker2.stop();
  }
});

test("coalesces concurrent probeNow calls and stop() prevents further probes", async () => {
  const pauses = new ModelPauses();
  const gate = deferred<AcpQuotaSnapshot>();
  let calls = 0;
  const unlocker = createQuotaPauseUnlocker({
    modelPauses: pauses,
    config: makeConfig,
    intervalMs: 60_000,
    fetchAcpQuota: async () => {
      calls++;
      return gate.promise;
    }
  });
  unlocker.start();
  pauses.pause("agy/gemini-3-pro", { durationMs: 3_600_000, kind: "quota" });
  const p1 = unlocker.probeNow();
  const p2 = unlocker.probeNow();
  expect(calls).toBe(1);
  gate.resolve(acpSnapshot([0]));
  await Promise.all([p1, p2]);

  unlocker.stop();
  pauses.pause("agy/gemini-3-pro", { durationMs: 3_600_000, kind: "quota" });
  await unlocker.probeNow();
  expect(calls).toBe(1);
});

test("pauseKindForVerdict keeps prolonged outages and auth errors as other while classifying quota and zero-balance pauses as quota", () => {
  // Prolonged outage / maintenance classified as quota_or_long must stay "other".
  expect(pauseKindForVerdict(
    { category: "quota_or_long", action: "fallback", resetAfterSeconds: 7200, shortReason: "scheduled maintenance" },
    new Error("Service unavailable for scheduled maintenance for 2 hours")
  )).toBe("other");
  expect(pauseKindForVerdict(
    { category: "quota_or_long", action: "fallback", resetAfterSeconds: null, shortReason: "prolonged upstream outage" },
    Object.assign(new Error("Service Unavailable"), { status: 503 })
  )).toBe("other");
  // Synthetic fallback default reason ("quota or rate limit") without quota error text stays "other".
  expect(pauseKindForVerdict(
    { category: "quota_or_long", action: "fallback", resetAfterSeconds: null, shortReason: "quota or rate limit" },
    new Error("Upstream cluster is down for maintenance")
  )).toBe("other");

  // Localized quota message identified by judge shortReason -> "quota".
  expect(pauseKindForVerdict(
    { category: "quota_or_long", action: "fallback", resetAfterSeconds: 1800, shortReason: "daily quota exhausted" },
    new Error("Daily allowance reached; resets later")
  )).toBe("quota");
  // Raw 429 / usage cap error -> "quota".
  expect(pauseKindForVerdict(
    { category: "quota_or_long", action: "fallback", resetAfterSeconds: 1500, shortReason: "cap hit" },
    new Error("Usage cap reached; try again in 25 minutes")
  )).toBe("quota");

  // Zero account balance classified as needs_human -> "quota" so top-up unlocks early.
  expect(pauseKindForVerdict(
    { category: "needs_human", action: "fallback", resetAfterSeconds: null, shortReason: "zero account balance" },
    Object.assign(new Error("Insufficient credits"), { status: 402 })
  )).toBe("quota");

  // Auth errors (401/403) stay "other" even if shortReason mentions quota or credits.
  expect(pauseKindForVerdict(
    { category: "needs_human", action: "fallback", resetAfterSeconds: null, shortReason: "subscription quota auth expired" },
    Object.assign(new Error("Unauthorized"), { status: 401 })
  )).toBe("other");
  expect(pauseKindForVerdict(
    { category: "transient", action: "fallback", resetAfterSeconds: null, shortReason: "rate limit blip" },
    Object.assign(new Error("Too Many Requests"), { status: 429 })
  )).toBe("other");
});
