import { expect, test } from "bun:test";
import { type ModelMessage } from "ai";
import { CacheSealer, type CacheSealerDeps, type SealResult, type SealSend } from "../src/server/modules/agent/cache-seal/cache-sealer.js";
import { CacheSealLedger } from "../src/server/modules/agent/cache-seal/seal-ledger.js";
import { withCacheMarksFor } from "../src/server/modules/agent/replay-target.js";
import type { StepPrompt } from "../src/server/modules/agent/wake-loop.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";

// When a quiet thread is sealed, what drops a seal, and how both layers of
// the safety net reach the ledger.

const HOUR = { type: "ephemeral", ttl: "1h" } as const;
const THREAD = "thr_a";
const user = (text: string): ModelMessage => ({ role: "user", content: [{ type: "text", text }] });
const reply = (text: string, calls: string[] = []): ModelMessage => ({
  role: "assistant",
  content: [{ type: "text", text }, ...calls.map((id) => ({ type: "tool-call" as const, toolCallId: id, toolName: "read", input: { path: `notes/${id}.md` } }))]
});
const result = (id: string, value: string): ModelMessage => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value } }] });

const candidate = (meta: Partial<NonNullable<WakeLlmCandidate["meta"]>> = {}): WakeLlmCandidate => {
  const full = { provider: "anthropic", providerType: "custom", providerName: "provider-1", model: "anthropic/claude-sonnet-5-5", reasoningEffort: "high" as const, ...meta };
  // As the SDK names its models: the call options read the model's provider.
  return { model: { provider: full.provider === "anthropic" ? "anthropic.messages" : "openai.responses", modelId: full.model } as never, meta: full };
};
const claude = candidate();
function promptOf(history: ModelMessage[], candidates: WakeLlmCandidate[] = [claude], tools: StepPrompt["tools"] = {}, systemText = "You manage the project-1 release."): StepPrompt {
  const messagesFor = (c: WakeLlmCandidate) => withCacheMarksFor(c, history, "5m");
  return {
    tools,
    systemContent: systemText,
    system: { role: "system", content: systemText, providerOptions: { anthropic: { cacheControl: HOUR } } },
    candidates,
    messagesFor,
    messages: messagesFor(candidates[0]!),
    promptMaxSeq: history.length,
    // As a wake step's prompt says it: its first candidate wrote for five minutes.
    cacheTtlFor: (c) => (c === candidates[0] ? "5m" : "1h")
  };
}

const sealed = (writes = 53): SealResult => ({ ok: true, outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: writes, cacheWrite1h: writes, finishedAt: 0 });

function harness(opts: { prompt: () => StepPrompt; results?: Array<SealResult | "throw">; beforeAnswer?: () => void; idle?: CacheSealerDeps["idle"] }) {
  const clock = { t: 0 };
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  const sends: SealSend[] = [];
  const results = [...(opts.results ?? [])];
  const flags = { sealable: true, archived: new Set<string>() };
  const ledger = new CacheSealLedger(() => clock.t);
  const sealer = new CacheSealer({
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const timer = { at: clock.t + ms, fn, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
    stepPromptFor: async () => opts.prompt(),
    threadSealable: (threadId) => flags.sealable && !flags.archived.has(threadId),
    sendSeal: async (send) => {
      sends.push(send);
      opts.beforeAnswer?.();
      const next = results.shift() ?? sealed();
      if (next === "throw") throw new Error("socket hang up");
      return next.ok ? { ...next, finishedAt: clock.t } : next;
    },
    ledger,
    ...(opts.idle ? { idle: opts.idle } : {})
  });
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const advance = async (to: number) => {
    clock.t = to;
    for (const timer of timers) {
      if (!timer.cancelled && timer.at <= to) { timer.cancelled = true; timer.fn(); }
    }
    await settle();
  };
  return { clock, sends, flags, ledger, sealer, advance, settle };
}

const HISTORY = [user("Draft the notes"), reply("Reading the changelog.", ["c1"])];

test("archived or paused: no seal and no ledger change", async () => {
  for (const setup of ["archived", "paused"] as const) {
    const h = harness({ prompt: () => promptOf(HISTORY) });
    h.sealer.noteStepSucceeded(THREAD, { prompt: promptOf(HISTORY), served: claude, startedAt: 0, finishedAt: 60_000, cacheReadTokens: 0 });
    if (setup === "archived") h.flags.sealable = false;
    if (setup === "paused") h.ledger.layer1(h.ledger.startSeal("provider-1", "anthropic/claude-sonnet-5-5")!, "short_write");
    const before = h.ledger.pauses();
    await h.advance(270_000);
    expect(h.sends).toHaveLength(0);
    expect(h.ledger.pauses()).toEqual(before);
  }
});

test("a model or effort changed since the step: the seal is dropped", async () => {
  const h = harness({ prompt: () => promptOf(HISTORY, [candidate({ reasoningEffort: "low" })]) });
  h.sealer.noteStepSucceeded(THREAD, { prompt: promptOf(HISTORY), served: claude, startedAt: 0, finishedAt: 60_000, cacheReadTokens: 0 });
  await h.advance(270_000);
  expect(h.sends).toHaveLength(0);
});

// The step cached 66,293 tokens; a seal that read only the 24,345 of its
// system part wrote the rest again instead of renewing it.
const rewrote: SealResult = { ok: true, outputTokens: 1, cacheReadTokens: 24_345, cacheWriteTokens: 42_981, cacheWrite1h: 42_981, finishedAt: 0 };

test("the try of a model paused for rewriting seals a step marked for five minutes, and a renewal there resumes it", async () => {
  const h = harness({ prompt: () => promptOf(HISTORY), results: [rewrote, { ok: true, outputTokens: 1, cacheReadTokens: 66_293, cacheWriteTokens: 1_040, cacheWrite1h: 1_040, finishedAt: 0 }] });
  h.sealer.noteStepSucceeded(THREAD, { prompt: promptOf(HISTORY), served: claude, startedAt: 0, finishedAt: 60_000, cacheReadTokens: 65_301, cacheWriteTokens: 992 });
  await h.advance(270_000);
  expect(h.sealer.shortMarksFor(claude)).toBe(false);
  // The try is due 24 h after the failure: a probe thread writes for five minutes.
  const at = 270_000 + 86_400_000;
  h.clock.t = at;
  expect(h.sealer.shortMarksFor(claude)).toBe(true);
  h.sealer.noteStepSucceeded(THREAD, { prompt: promptOf(HISTORY), served: claude, startedAt: at, finishedAt: at + 10_000, cacheReadTokens: 65_301, cacheWriteTokens: 992 });
  await h.advance(at + 270_000);
  expect(h.sends).toHaveLength(2);
  // It renewed them; the next step after a quiet spell reads the seal.
  h.clock.t = at + 270_000 + 400_000;
  h.sealer.noteStepSucceeded(THREAD, { prompt: promptOf(NEXT), served: claude, startedAt: h.clock.t, finishedAt: h.clock.t + 5_000, cacheReadTokens: 67_333 });
  await h.settle();
  expect([h.sealer.pauses(), h.sealer.shortMarksFor(claude)]).toEqual([[], true]);
});

const NEXT = [...HISTORY, result("c1", "the changelog"), user("[Runtime context] 15:04")];

test("a step its first candidate did not answer is excused, even when the sealed model answered it", async () => {
  const kilo = candidate({ providerName: "kilo", model: "anthropic/claude-sonnet-5.5" });
  const h = harness({ prompt: () => promptOf(HISTORY) });
  h.sealer.noteStepSucceeded(THREAD, { prompt: promptOf(HISTORY), served: claude, startedAt: 0, finishedAt: 60_000, cacheReadTokens: 0 });
  await h.advance(270_000);
  h.clock.t = 270_000 + 400_000;
  h.sealer.noteStepSucceeded(THREAD, { prompt: promptOf(NEXT, [kilo, claude]), served: claude, startedAt: h.clock.t, finishedAt: h.clock.t + 5_000, cacheReadTokens: 0 });
  await h.settle();
  expect(h.sealer.pauses()).toEqual([]);
});

// A seal being built is waiting all the same: a step that starts then and
// does not answer keeps that seal's time.
test("a step that starts and fails while the seal is built keeps that seal's time", async () => {
  const box: { h?: ReturnType<typeof harness>; once: boolean } = { once: true };
  box.h = harness({
    prompt: () => {
      if (box.once) {
        box.once = false;
        const h = box.h!;
        h.sealer.noteCallStarted(THREAD);
        h.clock.t = 271_000;
        h.sealer.noteStepFailed(THREAD, { prompt: promptOf(HISTORY), startedAt: 271_000 });
      }
      return promptOf(HISTORY);
    }
  });
  const h = box.h;
  h.sealer.noteStepSucceeded(THREAD, { prompt: promptOf(HISTORY), served: claude, startedAt: 0, finishedAt: 10_000, cacheReadTokens: 0 });
  await h.advance(270_000);
  await h.advance(275_000);
  expect(h.sends).toHaveLength(1);
});

// A step drops a waiting seal at its start; when its work before the call
// fails, the seal goes back with its own time and deadline.
test("a step that fails before its call puts the seal it dropped back as it was", async () => {
  const h = harness({ prompt: () => promptOf(HISTORY) });
  h.sealer.noteStepSucceeded(THREAD, { prompt: promptOf(HISTORY), served: claude, startedAt: 0, finishedAt: 10_000, cacheReadTokens: 0 });
  h.clock.t = 60_000;
  h.sealer.noteCallStarted(THREAD);
  h.sealer.noteStepNotCalled(THREAD);
  await h.advance(269_999);
  expect(h.sends).toHaveLength(0);
  await h.advance(270_000);
  expect(h.sends).toHaveLength(1);
});

test("a probe thread releases its slot on noteStepNotCalled, noteCompacted, or stepPromptFor error", async () => {
  let shouldThrow = false;
  const h = harness({
    prompt: () => {
      if (shouldThrow) throw new Error("prompt build failed");
      return promptOf(HISTORY);
    },
    results: [rewrote]
  });
  h.sealer.noteStepSucceeded("thr_a", { prompt: promptOf(HISTORY), served: claude, startedAt: 0, finishedAt: 10_000, cacheReadTokens: 65_301, cacheWriteTokens: 992 });
  await h.advance(270_000);

  const at = 270_000 + 86_400_000;
  h.clock.t = at;

  // noteStepNotCalled releases the probe.
  expect(h.sealer.shortMarksFor(claude, "thr_a", { claim: true })).toBe(true);
  h.sealer.noteCallStarted("thr_a");
  h.sealer.noteStepNotCalled("thr_a");
  expect(h.sealer.shortMarksFor(claude, "thr_b", { claim: true })).toBe(true);

  // noteCompacted releases the probe.
  h.sealer.noteCompacted("thr_b");
  expect(h.sealer.shortMarksFor(claude, "thr_a", { claim: true })).toBe(true);

  // stepPromptFor throwing inside seal() releases the quiet probe instead of holding it for 10 m.
  h.sealer.noteStepSucceeded("thr_a", { prompt: promptOf(HISTORY), served: claude, startedAt: at, finishedAt: at + 10_000, cacheReadTokens: 65_301, cacheWriteTokens: 992 });
  shouldThrow = true;
  await h.advance(at + 270_000);
  expect(h.sealer.shortMarksFor(claude, "thr_b", { claim: true })).toBe(true);
});
