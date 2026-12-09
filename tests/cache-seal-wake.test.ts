import { expect, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { CacheSealer } from "../src/server/modules/agent/cache-seal/cache-sealer.js";
import { CacheSealLedger } from "../src/server/modules/agent/cache-seal/seal-ledger.js";
import { createSealSender } from "../src/server/modules/agent/cache-seal/send-seal.js";
import { IdleCompactor } from "../src/server/modules/agent/idle-compaction/idle-compactor.js";
import type { IdleCompactOptions } from "../src/server/modules/agent/idle-compaction/types.js";
import type { ToolDispatcher } from "../src/server/modules/agent/wake-loop.js";
import { tool } from "ai";
import { z } from "zod";
import { createTestWakeScheduler, MANAGER_SCOPE, NO_TOOLS } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import { allMessages } from "./helpers/thread-messages.js";
import { testStore } from "./helpers/test-store.js";

// Wake steps and the cache seal together: a Claude step writes its messages
// for five minutes and its quiet thread is sealed once, as a call of its own;
// switched off, paused, a fallback or a subagent, the marks are an hour as
// before and nothing is sealed.

const HOUR = { type: "ephemeral", ttl: "1h" };
const FIVE = { type: "ephemeral", ttl: "5m" };
const CLAUDE_META = { provider: "anthropic", providerType: "openai-compatible", providerName: "provider-1", model: "anthropic/claude-sonnet-5-5", reasoningEffort: "high" as const };
const GPT_META = { provider: "openai-compatible", providerType: "openai-compatible", providerName: "provider-1", model: "openai/gpt-6.1-sol" };

type Prompt = Array<{ role: string; content: unknown; providerOptions?: { anthropic?: { cacheControl?: unknown } } }>;
const marksOf = (prompt: Prompt) => prompt.map((m) => m.providerOptions?.anthropic?.cacheControl ?? null);

function setup(opts: {
  claudeScript?: Parameters<typeof createMockLLM>[0];
  withGpt?: boolean;
  /** A second Claude, on another connection, as the fallback. */
  withClaudeFallback?: boolean;
  /** The same Claude on the same connection at another effort, as the fallback. */
  withSameModelFallback?: boolean;
  /** The primary takes no images (the fallback after it does). */
  primaryTakesNoImages?: boolean;
  /** The Claude fallback's model id (one with a fixed thinking budget takes no part). */
  fallbackModel?: string;
  dispatcher?: ToolDispatcher;
  subagent?: boolean;
  /** The step's work before its call (the compaction gate's hook). */
  beforeModelCall?: () => void | Promise<void>;
  /** An idle clock fed by the sealer, its compaction a spy. */
  withIdle?: boolean;
  /** Optional controllable clock for time-dependent tests. */
  now?: () => number;
} = {}) {
  const now = opts.now ?? (() => Date.now());
  const store = testStore(tempDir("md-cache-seal-"));
  onCleanup(() => store.db.close());
  const agentStore = new AgentStore(store.db);
  const thread = agentStore.createManagerThread("project-1 3.22 release");
  agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Draft the notes" } });
  agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "Looked at the changelog." } });
  const claude = createMockLLM(opts.claudeScript ?? [{ text: "Here is the draft.", finishReason: "stop" }, { text: ".", finishReason: "length" }], { provider: "anthropic.messages", modelId: CLAUDE_META.model });
  const gpt = createMockLLM([{ text: "Here is the draft.", finishReason: "stop" }], { provider: "openai.responses", modelId: GPT_META.model });
  const claude2 = createMockLLM([{ text: "Here is the draft.", finishReason: "stop" }, { text: ".", finishReason: "length" }], { provider: "anthropic.messages", modelId: "anthropic/claude-sonnet-5.5" });
  const claudeLow = createMockLLM([{ text: "Here is the draft.", finishReason: "stop" }], { provider: "anthropic.messages", modelId: CLAUDE_META.model });
  // Each candidate's own recorder, as the model router gives them: a row names its model.
  const recorderFor = (provider: string, model: string) => new AgentLlmCallRecorder({ store, provider, model, baseURL: "", apiMode: "streamText" });
  const recorder = recorderFor("anthropic", CLAUDE_META.model);
  const timers: Array<{ ms: number; fn: () => void }> = [];
  const ledger = new CacheSealLedger(now);
  const box: { stepPromptFor?: (threadId: string) => Promise<import("../src/server/modules/agent/wake-loop.js").StepPrompt> } = {};
  const idleTimers: Array<{ ms: number; fn: () => void }> = [];
  const compacted: Array<{ threadId: string; opts: IdleCompactOptions }> = [];
  const idle = opts.withIdle ? new IdleCompactor({
    settings: () => ({ enabled: true, leadMinutes: 5, minTokens: 200_000 }),
    now,
    setTimer: (fn, ms) => { const timer = { ms, fn }; idleTimers.push(timer); return { cancel: () => { idleTimers.splice(idleTimers.indexOf(timer), 1); } }; },
    typedLifetime: () => undefined,
    stepPromptFor: (threadId) => box.stepPromptFor!(threadId),
    threadCompactable: (threadId) => agentStore.getThreadById(threadId) !== null,
    alarmDueBy: () => false,
    compact: (threadId, o) => { compacted.push({ threadId, opts: o }); return "started"; }
  }) : null;
  const sealer = new CacheSealer({
    now,
    setTimer: (fn, ms) => { const timer = { ms, fn }; timers.push(timer); return { cancel: () => { timers.splice(timers.indexOf(timer), 1); } }; },
    stepPromptFor: (threadId) => box.stepPromptFor!(threadId),
    threadSealable: (threadId) => agentStore.getThreadById(threadId) !== null,
    sendSeal: createSealSender({ recorderFor: (c) => c.llmCallRecorder ?? null, threadScope: (threadId) => agentStore.getThreadById(threadId)?.scope ?? null, now }),
    ledger,
    ...(idle ? { idle } : {})
  });
  const { scheduler, wakeAndWait } = createTestWakeScheduler({
    agentStore,
    toolDispatcherForThread: () => opts.dispatcher ?? NO_TOOLS,
    llmModel: claude,
    llmCallRecorder: recorder,
    llmForThread: () => ({
      model: claude,
      // Each candidate records its own calls, as the model router gives them.
      candidates: [
        { model: claude, meta: CLAUDE_META, llmCallRecorder: recorder, ...(opts.primaryTakesNoImages ? { supportsImageInput: false } : {}) },
        ...(opts.withGpt ? [{ model: gpt, meta: GPT_META, llmCallRecorder: recorderFor("openai-compatible", GPT_META.model) }] : []),
        ...(opts.withClaudeFallback ? [{ model: claude2, meta: { ...CLAUDE_META, providerName: "kilo", model: opts.fallbackModel ?? "anthropic/claude-sonnet-5.5" }, llmCallRecorder: recorderFor("anthropic", opts.fallbackModel ?? "anthropic/claude-sonnet-5.5") }] : []),
        ...(opts.withSameModelFallback ? [{ model: claudeLow, meta: { ...CLAUDE_META, reasoningEffort: "low" as const }, llmCallRecorder: recorderFor("anthropic", CLAUDE_META.model) }] : [])
      ]
    }),
    buildToolScope: MANAGER_SCOPE,
    cacheSeal: sealer,
    ...(opts.beforeModelCall ? { beforeModelCallHook: async () => { await opts.beforeModelCall!(); } } : {}),
    ...(opts.subagent ? { stepRecordingForThread: () => ({ purpose: "subagent_step", metadata: {} }) } : {})
  });
  // As the runtime asks for it: a reply whose tools still run is kept whole.
  box.stepPromptFor = (threadId) => scheduler.stepPromptFor(threadId, { pendingResults: true });
  const ask = (text: string) => agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text } });
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  const fireTimers = async () => { for (const timer of timers.splice(0)) timer.fn(); await settle(); };
  const purposes = () => (store.db.prepare("select purpose, model, metadata_json from llm_calls order by created_at, id").all() as Array<{ purpose: string; model: string; metadata_json: string | null }>);
  const askWithImage = (text: string) => agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "user",
    content: { type: "text", text, attachments: [{ type: "image", id: "img-notes", name: "notes.png", mediaType: "image/png", data: "iVBORw0KGgo=", sizeBytes: 8 }] }
  });
  const fireIdle = async () => { for (const timer of idleTimers.splice(0)) timer.fn(); await settle(); };
  return { scheduler, idleTimers, compacted, fireIdle, store, agentStore, thread, claude, gpt, claude2, claudeLow, askWithImage, ledger, sealer, timers, wakeAndWait, ask, settle, fireTimers, purposes };
}

test("a participating first candidate's step marks its messages for five minutes; the system stays an hour", async () => {
  const s = setup();
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  const prompt = s.claude.calls[0]!.options.prompt as Prompt;
  expect(prompt.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
  expect(marksOf(prompt)).toEqual([HOUR, FIVE, null, FIVE]);
  const step = s.purposes().find((r) => r.purpose === "agent_wake_step")!;
  expect(JSON.parse(step.metadata_json!).cacheTtl).toBe("5m");
});

test("paused: hour-long marks as before sealing", async () => {
  const s = setup();
  s.ledger.layer1(s.ledger.startSeal("provider-1", CLAUDE_META.model)!, "short_write");
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  expect(marksOf(s.claude.calls[0]!.options.prompt as Prompt)).toEqual([HOUR, HOUR, null, HOUR]);
  expect(JSON.parse(s.purposes().find((r) => r.purpose === "agent_wake_step")!.metadata_json!).cacheTtl).toBe("1h");
});

// A fallback answers only when the leader fails, rarely twice in a row; an
// hour-long write there is paid for and never read.
test("a Claude fallback writes its messages for five minutes and is never sealed", async () => {
  const s = setup({ withClaudeFallback: true, claudeScript: [{ error: "The operation timed out." }] });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(marksOf(s.claude2.calls[0]!.options.prompt as Prompt)).toEqual([HOUR, FIVE, null, FIVE]);
  expect(s.timers).toHaveLength(0);
  // Each attempt's row says what its own marks asked for.
  const ttlOf = (model: string) => JSON.parse(s.purposes().find((r) => r.model === model)!.metadata_json!).cacheTtl;
  expect([ttlOf(CLAUDE_META.model), ttlOf("anthropic/claude-sonnet-5.5")]).toEqual(["5m", "5m"]);
});

// The call says which candidate answered: a fallback of the same model on the
// same connection at another effort is not taken for the leader.
test("a fallback of the same model at another effort that answers is not sealed for the leader", async () => {
  const s = setup({ withSameModelFallback: true, claudeScript: [{ error: "The operation timed out." }] });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(s.claudeLow.calls).toHaveLength(1);
  expect(s.timers).toHaveLength(0);
});

// The primary takes no images: the Claude after it leads every step of the
// thread, not now and then, so it is sealed as the leader.
test("a Claude model that leads because the primary takes no images is sealed", async () => {
  const s = setup({ withClaudeFallback: true, primaryTakesNoImages: true });
  await s.wakeAndWait(s.thread.id, "user", s.askWithImage("What do these notes say?").id);
  await s.settle();
  expect(s.claude.calls).toHaveLength(0);
  expect(marksOf(s.claude2.calls[0]!.options.prompt as Prompt)).toEqual([HOUR, FIVE, null, FIVE]);
  expect(s.timers).toHaveLength(1);
  await s.fireTimers();
  expect(s.claude2.calls).toHaveLength(2);
  expect(s.claude2.calls[1]!.options.maxOutputTokens).toBe(1);
});

test("a fallback of another family served the step: it records no cache lifetime, and no seal is sent", async () => {
  const s = setup({ withGpt: true, claudeScript: [{ error: "The operation timed out." }] });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  const gptRow = s.purposes().find((r) => r.model === GPT_META.model)!;
  expect("cacheTtl" in JSON.parse(gptRow.metadata_json!)).toBe(false);
  await s.settle();
  await s.fireTimers();
  expect(s.claude.calls).toHaveLength(1);
  expect(s.timers).toHaveLength(0);
});

test("a quiet thread gets one seal: the step's prompt and reply, an hour-long mark, one output token, recorded as agent_cache_seal", async () => {
  const s = setup();
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(s.timers).toHaveLength(1);
  expect(s.timers[0]!.ms).toBeGreaterThan(260_000);
  expect(s.timers[0]!.ms).toBeLessThanOrEqual(270_000);
  const messagesBefore = allMessages(s.agentStore, s.thread.id).length;
  await s.fireTimers();
  expect(s.claude.calls).toHaveLength(2);
  const seal = s.claude.calls[1]!.options;
  expect(seal.maxOutputTokens).toBe(1);
  const prompt = seal.prompt as Prompt;
  expect(prompt.map((m) => m.role)).toEqual(["system", "user", "assistant", "user", "assistant", "user"]);
  expect(marksOf(prompt)).toEqual([HOUR, null, null, null, HOUR, null]);
  expect(prompt.at(-1)!.content).toEqual([{ type: "text", text: "." }]);
  expect(s.purposes().map((r) => r.purpose)).toEqual(["agent_wake_step", "agent_cache_seal"]);
  expect(JSON.parse(s.purposes()[1]!.metadata_json!)).toMatchObject({ cacheTtl: "1h", threadScope: "manager" });
  expect(allMessages(s.agentStore, s.thread.id)).toHaveLength(messagesBefore);
});

// A pause while a tool still runs: the reply is sealed whole, its call
// answered by a placeholder, so the next step (with the real result) reads it.
test("a seal while the step's tool still runs keeps the reply whole, and the next step reads it", async () => {
  let release!: () => void;
  const running = new Promise<void>((resolve) => { release = resolve; });
  const dispatcher: ToolDispatcher = {
    registry: { tools: { read: tool({ description: "Reads a file.", inputSchema: z.object({ path: z.string() }) }) } },
    dispatch: async () => { await running; return { result: "the notes" }; }
  };
  const s = setup({
    dispatcher,
    claudeScript: [
      { text: "Reading the notes.", toolCalls: [{ toolCallId: "c1", toolName: "read", args: { path: "notes.md" } }], finishReason: "tool-calls" },
      // The seal: one output token, as the provider answers it.
      { text: ".", finishReason: "length", usage: { promptTokens: 200, completionTokens: 1 } },
      { text: "Done.", finishReason: "stop" }
    ]
  });
  const wake = s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  for (let i = 0; i < 50 && s.timers.length === 0; i++) await s.settle();
  await s.fireTimers();
  const seal = s.claude.calls[1]!.options.prompt as Prompt;
  const reply = seal.at(-2)!;
  expect(reply.role).toBe("assistant");
  expect((reply.content as Array<{ type: string }>).map((p) => p.type)).toContain("tool-call");
  expect(marksOf(seal).at(-2)).toEqual(HOUR);
  expect(seal.at(-1)!.role).toBe("tool");
  release();
  await wake;
  await s.settle();
  expect(s.claude.calls).toHaveLength(3);
  expect(s.ledger.pauses()).toEqual([]);
});

test("a subagent's steps keep hour-long marks and are never sealed", async () => {
  const s = setup({ subagent: true });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(marksOf(s.claude.calls[0]!.options.prompt as Prompt)).toEqual([HOUR, HOUR, null, HOUR]);
  expect(s.timers).toHaveLength(0);
});

// A turn that ends without an answer — the step failed, or the model was cut
// off at the output limit for the last time — sent its prompt with
// five-minute marks; the quiet thread is sealed.
test("a step that failed still seals its quiet thread", async () => {
  const s = setup({ claudeScript: [{ error: new Error("Bad request: the request was refused") }, { text: ".", finishReason: "length" }] });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(s.timers).toHaveLength(1);
  await s.fireTimers();
  expect(s.claude.calls).toHaveLength(2);
  expect(s.claude.calls[1]!.options.maxOutputTokens).toBe(1);
  expect(s.purposes().map((r) => r.purpose)).toEqual(["agent_wake_step", "agent_cache_seal"]);
});

test("a turn ended by a reply cut off at the output limit is sealed", async () => {
  const cut = { text: "The notes so far", finishReason: "length" as const };
  const s = setup({ claudeScript: [cut, cut, cut, { text: ".", finishReason: "length" }] });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(s.claude.calls).toHaveLength(3);
  expect(s.timers).toHaveLength(1);
  await s.fireTimers();
  expect(s.claude.calls).toHaveLength(4);
  expect(s.claude.calls[3]!.options.maxOutputTokens).toBe(1);
});

// The step drops a waiting seal before its work before the call (context,
// hooks, images), not just before the call: one due in that work never goes
// out beside the call.
test("a seal due during the work before a step's call is not sent beside it", async () => {
  const box: { during?: () => Promise<void> } = {};
  const s = setup({
    claudeScript: [{ text: "Here is the draft.", finishReason: "stop" }, { text: "Added the date.", finishReason: "stop" }, { text: ".", finishReason: "length" }],
    beforeModelCall: () => box.during?.()
  });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(s.timers).toHaveLength(1);
  box.during = () => s.fireTimers();
  await s.wakeAndWait(s.thread.id, "user", s.ask("Also add the date").id);
  await s.settle();
  expect(s.claude.calls.map((c) => c.options.maxOutputTokens ?? null)).not.toContain(1);
});

// Dropped at the step's start, a waiting seal goes back when the work before
// the call fails: no call followed, so nothing else keeps the cache.
test("a step whose work before its call fails puts the waiting seal back", async () => {
  const box = { fail: false };
  const s = setup({ beforeModelCall: () => { if (box.fail) throw new Error("the runtime context could not be built"); } });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(s.timers).toHaveLength(1);
  box.fail = true;
  await s.wakeAndWait(s.thread.id, "user", s.ask("Also add the date").id);
  await s.settle();
  expect(s.claude.calls).toHaveLength(1);
  expect(s.timers).toHaveLength(1);
  await s.fireTimers();
  expect(s.claude.calls).toHaveLength(2);
  expect(s.claude.calls[1]!.options.maxOutputTokens).toBe(1);
});

// Leading, a Claude that takes no part in sealing (a fixed thinking budget)
// answers every step: it keeps hour-long marks, as before sealing.
test("a Claude model that leads but cannot be sealed keeps hour-long marks", async () => {
  const s = setup({ withClaudeFallback: true, primaryTakesNoImages: true, fallbackModel: "anthropic/claude-sonnet-4-5" });
  await s.wakeAndWait(s.thread.id, "user", s.askWithImage("What do these notes say?").id);
  await s.settle();
  expect(marksOf(s.claude2.calls[0]!.options.prompt as Prompt)).toEqual([HOUR, HOUR, null, HOUR]);
  expect(s.timers).toHaveLength(0);
});

// Idle compaction, end to end: the seal wrote for an hour, so the idle clock
// asks for a compaction 55 minutes after the seal started, on the warm model.
test("a quiet Claude thread is compacted 55 minutes after its seal", async () => {
  const s = setup({
    withIdle: true,
    claudeScript: [
      { text: "Here is the draft.", finishReason: "stop" },
      {
        text: ".", finishReason: "length", usage: { promptTokens: 240, completionTokens: 1, cacheReadTokens: 180, cacheWriteTokens: 53 },
        providerMetadata: { anthropic: { usage: { cache_creation: { ephemeral_1h_input_tokens: 53, ephemeral_5m_input_tokens: 0 } } } }
      }
    ]
  });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  await s.fireTimers();
  expect(s.claude.calls).toHaveLength(2);
  expect(s.idleTimers.map((t) => Math.round(t.ms / 60_000))).toEqual([55]);
  await s.fireIdle();
  expect(s.compacted).toHaveLength(1);
  expect(s.compacted[0]!.opts.idleMinutes).toBe(55);
  expect(s.compacted[0]!.opts.only({ model: s.claude, meta: CLAUDE_META })).toBe(true);
  expect(s.compacted[0]!.opts.only({ model: s.claude, meta: { ...CLAUDE_META, reasoningEffort: "low" } })).toBe(false);
});

// Paused, a Claude step writes for an hour itself: its own hour-long write
// arms the idle clock, 55 minutes after the step's call started.
test("paused, a Claude step that wrote for an hour arms the idle clock", async () => {
  const s = setup({
    withIdle: true,
    claudeScript: [{
      text: "Here is the draft.", finishReason: "stop", usage: { promptTokens: 240, completionTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 240 },
      providerMetadata: { anthropic: { usage: { cache_creation: { ephemeral_1h_input_tokens: 240, ephemeral_5m_input_tokens: 0 } } } }
    }]
  });
  s.ledger.layer1(s.ledger.startSeal("provider-1", CLAUDE_META.model)!, "short_write");
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(s.timers).toHaveLength(0);
  expect(s.idleTimers.map((t) => Math.round(t.ms / 60_000))).toEqual([55]);
});

// With the prompt the runtime builds: the step's messages are the start of
// the seal's, so what the step cached is what the seal must read. A seal that
// read only the system part's hour-long entry wrote the rest again.
const fiveMinuteStep = {
  text: "Here is the draft.", finishReason: "stop" as const, usage: { promptTokens: 5_007, completionTokens: 4, cacheReadTokens: 1_000, cacheWriteTokens: 4_000 },
  providerMetadata: { anthropic: { usage: { cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 4_000 } } } }
};
const systemOnlySeal = {
  text: ".", finishReason: "length" as const, usage: { promptTokens: 5_030, completionTokens: 1, cacheReadTokens: 1_000, cacheWriteTokens: 4_023 },
  providerMetadata: { anthropic: { usage: { cache_creation: { ephemeral_1h_input_tokens: 4_023, ephemeral_5m_input_tokens: 0 } } } }
};

test("a seal of the step's own prompt that read only the system part rewrote: the model pauses", async () => {
  const s = setup({ claudeScript: [fiveMinuteStep, systemOnlySeal] });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  await s.fireTimers();
  expect(s.claude.calls).toHaveLength(2);
  expect(s.ledger.pauses().map((p) => p.failure)).toEqual(["rewrote"]);
});

// A message before the step deleted while the seal waits (one left unanswered
// may go): the seal's prompt no longer starts as the step's did, so its full
// write is not judged against what the step cached.
test("a message deleted while the seal waits: the seal is not judged against what the step cached", async () => {
  const s = setup({ claudeScript: [fiveMinuteStep, systemOnlySeal] });
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  const first = allMessages(s.agentStore, s.thread.id).find((m) => m.role === "user")!;
  s.agentStore.removeMessages(s.thread.id, [first.id]);
  await s.fireTimers();
  expect(s.claude.calls).toHaveLength(2);
  expect(s.ledger.pauses()).toEqual([]);
});

test("when a rewrote try is due, only one waking thread claims 5m marks; stepPromptFor (skill nudge) never claims and other threads stay 1h", async () => {
  const clock = { t: 1_000_000 };
  const s = setup({
    now: () => clock.t,
    claudeScript: [
      { text: "Thread A probe step.", finishReason: "stop" },
      { text: "Thread B normal step.", finishReason: "stop" }
    ]
  });
  const threadB = s.agentStore.createManagerThread("project-1 second thread");
  s.agentStore.appendMessage({ threadId: threadB.id, role: "user", source: "user", content: { type: "text", text: "Check status" } });
  s.agentStore.appendMessage({ threadId: threadB.id, role: "assistant", source: "self", content: { type: "assistant", text: "Checking." } });

  // Pause the model for rewrote, then advance 24 h so the renewal try is due.
  s.ledger.layer1(s.ledger.startSeal("provider-1", CLAUDE_META.model)!, "rewrote");
  clock.t += 86_400_000;

  // stepPromptFor({ stepMarks: true }) (used by skillNudge) must NOT claim the probe slot.
  const nudgePromptBefore = await s.scheduler.stepPromptFor(threadB.id, { stepMarks: true });
  expect(nudgePromptBefore.cacheTtlFor?.(nudgePromptBefore.candidates[0]!)).toBe("1h");

  // Thread A wakes and claims the single probe slot (5m) and arms one seal timer.
  await s.wakeAndWait(s.thread.id, "user", s.ask("Go on").id);
  await s.settle();
  expect(marksOf(s.claude.calls[0]!.options.prompt as Prompt)).toEqual([HOUR, FIVE, null, FIVE]);
  expect(s.timers).toHaveLength(1);

  // stepPromptFor({ stepMarks: true }) on the active probe thread matches its 5m marks.
  const nudgePromptProbe = await s.scheduler.stepPromptFor(s.thread.id, { stepMarks: true });
  expect(nudgePromptProbe.cacheTtlFor?.(nudgePromptProbe.candidates[0]!)).toBe("5m");

  // Thread B wakes concurrently: it stays on 1h marks and arms NO seal timer.
  const msgB = s.agentStore.appendMessage({ threadId: threadB.id, role: "user", source: "user", content: { type: "text", text: "Continue" } });
  await s.wakeAndWait(threadB.id, "user", msgB.id);
  await s.settle();
  expect(marksOf(s.claude.calls[1]!.options.prompt as Prompt)).toEqual([HOUR, HOUR, null, HOUR]);
  expect(s.timers).toHaveLength(1);
});
