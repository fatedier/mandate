import { expect, test } from "bun:test";
import { tool, type ModelMessage } from "ai";
import { z } from "zod";
import { idleCacheLifetimeMinutes } from "../src/server/modules/agent/idle-compaction/cache-lifetime.js";
import { IdleCompactor } from "../src/server/modules/agent/idle-compaction/idle-compactor.js";
import { SqliteIdleClockStore, type IdleClockStore } from "../src/server/modules/agent/idle-compaction/idle-clock-store.js";
import type { IdleCompactOptions } from "../src/server/modules/agent/idle-compaction/types.js";
import { systemFingerprint, toolSetFingerprint } from "../src/server/modules/agent/cache-seal/seal-request.js";
import type { SealStep } from "../src/server/modules/agent/cache-seal/cache-sealer.js";
import type { StepPrompt } from "../src/server/modules/agent/wake-loop.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import { testStore } from "./helpers/test-store.js";

// The idle clock: armed by a call that kept the thread's cache, it fires a
// few minutes before that cache expires and asks for a compaction on the warm
// model, unless anything changed since.

const MIN = 60_000;
const THREAD = "thr_a";
const candidate = (meta: Partial<NonNullable<WakeLlmCandidate["meta"]>>): WakeLlmCandidate =>
  ({ model: { provider: "mock", modelId: meta.model ?? "m" } as never, meta: { providerName: "provider-1", reasoningEffort: "high", ...meta } });
const claude = candidate({ provider: "anthropic", model: "anthropic/claude-sonnet-5-5" });
const claudeLow = candidate({ provider: "anthropic", model: "anthropic/claude-sonnet-5-5", reasoningEffort: "low" });
const gpt = candidate({ provider: "openai-compatible", model: "openai/gpt-6.1-sol" });
const deepseek = candidate({ provider: "openai-compatible", model: "deepseek/deepseek-v4-flash" });
const history: ModelMessage[] = [{ role: "user", content: "Draft the 3.22 notes" }];

function promptOf(candidates: WakeLlmCandidate[], opts: { ttl?: "5m" | "1h"; system?: string; tools?: StepPrompt["tools"] } = {}): StepPrompt {
  return {
    tools: opts.tools ?? {}, systemContent: opts.system ?? "You manage the project-1 release.", system: opts.system ?? "You manage the project-1 release.",
    candidates, messagesFor: () => history, messages: history, promptMaxSeq: 1,
    cacheTtlFor: (c) => (c === candidates[0] ? opts.ttl ?? "5m" : "1h")
  };
}
const step = (prompt: StepPrompt, served: WakeLlmCandidate, at: number, counts: Partial<Pick<SealStep, "cacheReadTokens" | "cacheWriteTokens" | "cacheWrite1hTokens">>): SealStep =>
  ({ prompt, served, startedAt: at, finishedAt: at + 10_000, cacheReadTokens: 0, ...counts });

function harness(opts: {
  prompt?: () => StepPrompt;
  typed?: (c: WakeLlmCandidate) => number | undefined;
  lead?: number;
  start?: number;
  store?: IdleClockStore;
  isThreadBusy?: (threadId: string) => boolean;
} = {}) {
  const clock = { t: opts.start ?? 0 };
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  const compacted: Array<{ threadId: string; opts: IdleCompactOptions }> = [];
  const flags = { enabled: true, compactable: true, alarm: false };
  const box: { idle?: IdleCompactor } = {};
  const idle = new IdleCompactor({
    settings: () => ({ enabled: flags.enabled, leadMinutes: opts.lead ?? 5, minTokens: 200_000 }),
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const timer = { at: clock.t + ms, fn, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
    typedLifetime: opts.typed ?? (() => undefined),
    stepPromptFor: async () => (opts.prompt ?? (() => promptOf([claude], { ttl: "5m" })))(),
    threadCompactable: () => flags.compactable,
    alarmDueBy: () => flags.alarm,
    compact: (threadId, o) => { compacted.push({ threadId, opts: o }); return "started"; },
    ...(opts.store ? { store: opts.store } : {}),
    ...(opts.isThreadBusy ? { isThreadBusy: opts.isThreadBusy } : {})
  });
  box.idle = idle;
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  const pending = () => timers.filter((t) => !t.cancelled);
  const advance = async (to: number) => {
    clock.t = to;
    for (const timer of timers) {
      if (!timer.cancelled && timer.at <= to) { timer.cancelled = true; timer.fn(); }
    }
    await settle();
  };
  /** A seal of `c` that wrote for an hour, as the sealer tells it. */
  const seal = async (c: WakeLlmCandidate, startedAt: number, prompt = promptOf([c])) => {
    idle.noteSeal(THREAD, { candidate: c, startedAt, systemFingerprint: systemFingerprint(prompt.system), toolsFingerprint: await toolSetFingerprint(prompt.tools) });
  };
  return { idle, clock, timers, pending, compacted, flags, advance, settle, seal };
}

test("lifetimes by family: Claude 60 at most, GPT 30, any other off unless typed", () => {
  expect([undefined, 30, 90, 0].map((typed) => idleCacheLifetimeMinutes(claude.meta, typed))).toEqual([60, 30, 60, 0]);
  expect([undefined, 45, 0].map((typed) => idleCacheLifetimeMinutes(gpt.meta, typed))).toEqual([30, 45, 0]);
  expect(idleCacheLifetimeMinutes({ provider: "openai", model: "gpt-5.5" }, undefined)).toBe(30);
  expect([undefined, 45].map((typed) => idleCacheLifetimeMinutes(deepseek.meta, typed))).toEqual([0, 45]);
  // A ChatGPT sign-in's models and a Kilo model on Chat are not among the two GPT cases.
  expect([idleCacheLifetimeMinutes({ provider: "codex", model: "gpt-5.6-sol" }, undefined), idleCacheLifetimeMinutes({ provider: "kilo", model: "openai/gpt-6.1-sol" }, undefined)]).toEqual([0, 0]);
});

test("it gives up when switched off, the thread is gone, an alarm is due, or the model, effort, system or tools changed", async () => {
  const search = { web_search: tool({ description: "Searches the web.", inputSchema: z.object({ query: z.string() }) }) };
  const variants: Array<[string, (h: ReturnType<typeof harness>) => void, (() => StepPrompt) | undefined]> = [
    ["control", () => {}, undefined],
    ["off", (h) => { h.flags.enabled = false; }, undefined],
    ["gone", (h) => { h.flags.compactable = false; }, undefined],
    ["alarm", (h) => { h.flags.alarm = true; }, undefined],
    ["effort", () => {}, () => promptOf([claudeLow])],
    ["model", () => {}, () => promptOf([gpt])],
    ["system", () => {}, () => promptOf([claude], { system: "You manage the project-2 release." })],
    ["tools", () => {}, () => promptOf([claude], { tools: search })]
  ];
  for (const [name, change, prompt] of variants) {
    const h = harness(prompt ? { prompt } : {});
    await h.seal(claude, 0);
    change(h);
    await h.advance(55 * MIN);
    expect([name, h.compacted.length]).toEqual([name, name === "control" ? 1 : 0]);
  }
});

test("a step whose tools cannot be fingerprinted keeps nothing of the thread", async () => {
  const h = harness();
  const broken = { get description(): string { throw new Error("tool description unreadable"); } } as unknown as StepPrompt["tools"][string];
  h.idle.noteStep(THREAD, step(promptOf([claude], { ttl: "1h", tools: { broken } }), claude, 0, { cacheWriteTokens: 500, cacheWrite1hTokens: 500 }));
  await h.settle();
  const kept = h.idle as unknown as { armed: Map<string, unknown>; arming: Map<string, unknown>; firing: Map<string, unknown> };
  expect([kept.armed.size, kept.arming.size, kept.firing.size]).toEqual([0, 0, 0]);
});

test("SqliteIdleClockStore persists armed clocks across restarts and removes them on fire", async () => {
  const dbStore = testStore(tempDir("md-idle-clock-"));
  onCleanup(() => dbStore.db.close());
  const clockStore = new SqliteIdleClockStore(dbStore.db);

  // First process arms a 1h Claude step at t = 0 and shuts down at t = 10 m.
  const h1 = harness({ store: clockStore, start: 0 });
  h1.idle.noteStep(THREAD, step(promptOf([claude], { ttl: "1h" }), claude, 0, { cacheWriteTokens: 500, cacheWrite1hTokens: 500 }));
  await h1.settle();
  expect(clockStore.loadAll()).toHaveLength(1);
  h1.idle.dispose();
  // dispose() cancels timers without erasing persisted rows.
  expect(clockStore.loadAll()).toHaveLength(1);

  // Second process recovers at t = 10 m, then shuts down again at t = 25 m:
  // recovery must keep the persisted row intact across consecutive restarts.
  const h2 = harness({ store: clockStore, start: 10 * MIN });
  h2.idle.recoverAtStartup();
  expect(h2.pending().map((t) => t.at)).toEqual([55 * MIN]);
  h2.idle.dispose();
  expect(clockStore.loadAll()).toHaveLength(1);

  // Third process recovers at t = 25 m and fires at t = 55 m, deleting the row.
  const h3 = harness({ store: clockStore, start: 25 * MIN });
  h3.idle.recoverAtStartup();
  // Calling recoverAtStartup() twice is idempotent.
  h3.idle.recoverAtStartup();
  expect(h3.pending().map((t) => t.at)).toEqual([55 * MIN]);
  await h3.advance(55 * MIN);
  expect(h3.compacted).toHaveLength(1);
  expect(h3.compacted[0]!.opts.idleMinutes).toBe(55);
  expect(clockStore.loadAll()).toEqual([]);
});
