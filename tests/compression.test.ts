import { describe, expect, test } from "bun:test";
import {
  estimateMessagesTokens, runCompression
} from "../src/server/modules/agent/compression.js";
import { WakeLock } from "../src/server/modules/agent/wake-lock.js";
import type { StepPrompt, WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
import { ANTHROPIC_CACHE_CONTROL } from "../src/server/modules/llm/anthropic-cache.js";
import {
  createAgentCompressionController
} from "../src/server/runtime/agent-compression-controller.js";
import { runAgentCompressionLlm } from "../src/server/runtime/agent-compression-llm.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { freshAgentEnv, freshStoresEnv } from "./helpers/fixtures.js";
import { contentOf, stub } from "./helpers/typed.js";
import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import { z } from "zod";
import type { Config } from "../src/server/config.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { allMessages } from "./helpers/thread-messages.js";
import { llmCallDetails } from "./helpers/llm-calls.js";

/** What the compaction gate hands a run: the read cursors, and the threshold
 *  it was gated on (80k: a quarter of it is the 20k retention budget these
 *  tests were written against). */
const AS_GATED = { cursors: { resetThread() {} }, thresholdTokens: 80_000 };

const fresh = () => freshAgentEnv("md-cmp-");
/** The controller reads only the compression threshold from its config. */
const configWithThreshold = (compressionThresholdTokens: number) =>
  stub<Config>({ agent: stub<Config["agent"]>({ compressionThresholdTokens }) });

// A voice transcript can be written to the personal agent's thread while its summariser
// runs; it lands behind the summary, out of the window, and leaves with the
// hidden messages so extraction still reads every message once.
test("runCompression: a row written while the summariser runs leaves with the hidden ones", async () => {
  const { agentStore } = fresh();
  const thread = agentStore.getOrCreateThread("worker", "wkr-late");
  agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "old ".repeat(90_000) } });
  agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "text", text: "assistant detail" } });
  agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "latest user intent" } });
  let late: { id: string } | null = null;
  const result = await runCompression({ ...AS_GATED, agentStore, summarizer: async () => {
    late = agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "voice", content: { type: "text", text: "spoken meanwhile" } });
    return { summaryText: "summary" };
  } }, thread.id);
  const hidden = result!.hiddenMessages.map((m) => m.id);
  expect(hidden).toContain(late!.id);
  // The boundary counts every row this compaction hid, the late one too.
  expect(contentOf(result!.summaryMessage, "summary").compactedCount).toBe(hidden.length);
  const active = agentStore.getActiveMessages(thread.id).map((m) => m.id);
  const every = allMessages(agentStore, thread.id).filter((m) => m.id !== result!.summaryMessage.id).map((m) => m.id);
  expect([...hidden, ...active.filter((id) => id !== result!.summaryMessage.id)].sort()).toEqual(every.sort());
});

// On Codex the summary is streamed (doGenerate throws), and reasoning is asked
// for only when the model supports it.
const codexReasoning: {
  name: string;
  supportsReasoning: boolean;
  reasoning: string | undefined;
  forceReasoning: true | undefined;
}[] = [
  {
    name: "runAgentCompressionLlm uses streaming for OpenAI Codex",
    supportsReasoning: true,
    reasoning: "high",
    forceReasoning: true
  },
  {
    name: "runAgentCompressionLlm omits reasoning when model disables reasoning support",
    supportsReasoning: false,
    reasoning: undefined,
    forceReasoning: undefined
  }
];

test.each(codexReasoning)("$name", async ({ supportsReasoning, reasoning, forceReasoning }) => {
  const streamCalls: any[] = [];
  const model = {
    specificationVersion: "v3" as const,
    provider: "mock-codex",
    modelId: "mock-codex",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("Codex compression must not use doGenerate");
    },
    async doStream(options: any) {
      streamCalls.push(options);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "text-0" });
            controller.enqueue({ type: "text-delta", id: "text-0", delta: "compressed summary" });
            controller.enqueue({ type: "text-end", id: "text-0" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: 3, text: 3, reasoning: undefined }
              }
            });
            controller.close();
          }
        })
      };
    }
  };

  const result = await runAgentCompressionLlm({
    model,
    provider: "codex",
    reasoningEffort: "high",
    supportsReasoning,
    system: "summarize",
    messages: [{ role: "user", content: "text" }]
  });

  expect(result.text).toBe("compressed summary");
  expect(streamCalls.length).toBe(1);
  expect(streamCalls[0].reasoning).toBe(reasoning);
  expect(streamCalls[0].providerOptions?.openai?.forceReasoning).toBe(forceReasoning);
});

// The newest retainable turn is kept regardless of its size, so a turn that
// alone blows the retained budget is kept as a truncated copy. Each row pins the
// copy's length on BOTH sides. An upper bound alone would still pass if the
// budget regressed to 20_000 chars; the lower bound is what catches that.
const truncations: { name: string; text: string; thresholdTokens?: number; min: number; max: number }[] = [
  {
    // Far over the 20k-token budget: without truncation the whole paste would
    // survive and compression would reclaim almost nothing.
    // Latin text: 20_000 tokens * 4 chars / 1.15 margin ≈ 69_565 chars.
    name: "runCompression: truncates a retained user message that alone blows the budget",
    text: "paste ".repeat(90_000),
    min: 65_000,
    max: 70_000
  },
  {
    // estimateStringChars weighs one CJK character as 4, so the same token
    // budget buys ~4x fewer of them. Cutting by raw length would leave this at
    // roughly 4.6x the budget it is supposed to enforce.
    // CJK: 69_565 effective chars / 4 per char ≈ 17_391 real characters.
    name: "runCompression: the truncation budget counts CJK weight, not raw characters",
    text: "压缩保真度测试用例".repeat(20_000),
    min: 15_000,
    max: 18_000
  },
  {
    // The truncation budget is the only thing standing between a small
    // threshold and a post-compression window that is still over it.
    // 1_000 tokens * 4 chars / 1.15 margin ≈ 3_478 chars, not 69_565.
    name: "runCompression: a clamped budget also bounds the truncated copy",
    text: "paste ".repeat(90_000),
    thresholdTokens: 4_000,
    min: 3_000,
    max: 4_000
  }
];

test.each(truncations)("$name", async ({ text, thresholdTokens, min, max }) => {
  const { agentStore } = fresh();
  const thread = agentStore.getOrCreateThread("worker", "wkr-retain-truncate");
  agentStore.appendMessage({
    threadId: thread.id, role: "assistant", source: "self",
    content: { type: "text", text: "assistant detail" }
  });
  const huge = agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "user",
    content: { type: "text", text }
  });

  const result = await runCompression({
    ...AS_GATED,
    agentStore,
    summarizer: async () => ({ summaryText: "summarized" }),
    ...(thresholdTokens === undefined ? {} : { thresholdTokens })
  }, thread.id);

  const content = contentOf(result!.summaryMessage, "summary");
  expect(content.retained).toHaveLength(1);
  expect(content.retained![0].id).toBe(huge.id);
  const truncated = content.retained![0].truncatedText;
  expect(typeof truncated).toBe("string");
  expect(truncated!.length).toBeLessThan(text.length);
  expect(truncated!.length).toBeGreaterThan(min);
  expect(truncated!.length).toBeLessThan(max);
});

describe("compression controller — model candidates", () => {
  async function compressWith(
    primaryScript: Parameters<typeof createMockLLM>[0],
    fallbackScript: Parameters<typeof createMockLLM>[0]
  ) {
    const env = freshStoresEnv("md-cmp-candidates-");
    const { store, agentStore } = env;
    const thread = agentStore.getOrCreateThread("manager", null);
    agentStore.appendMessage({
      threadId: thread.id, role: "user", source: "user",
      content: { type: "text", text: "old ".repeat(90_000) }
    });
    agentStore.appendMessage({
      threadId: thread.id, role: "user", source: "user",
      content: { type: "text", text: "latest request" }
    });
    const primary = createMockLLM(primaryScript, { mode: "stream", provider: "codex", modelId: "gpt-5.5" });
    const fallback = createMockLLM(fallbackScript, { mode: "stream", provider: "kilo", modelId: "gpt-5.5" });
    const recorderFor = (provider: string) => new AgentLlmCallRecorder({
      store, provider, model: "gpt-5.5", baseURL: "", apiMode: "streamText"
    });
    const primaryRecorder = recorderFor("codex");
    const fallbackRecorder = recorderFor("kilo");
    const controller = createAgentCompressionController({
      config: configWithThreshold(10),
      store,
      extractWindow: () => {},
      agentStore,
      cursors: { resetThread: () => {} },
      sse: stub<AgentSseEmitter>({ emit: () => {} }),
      compressionForThread: () => ({
        supportsReasoning: undefined,
        model: primary,
        provider: "codex",
        recorder: primaryRecorder,
        candidates: [
          { model: primary, provider: "codex", supportsReasoning: undefined, recorder: primaryRecorder },
          { model: fallback, provider: "kilo", supportsReasoning: undefined, recorder: fallbackRecorder }
        ]
      }),
      buildSystemPrompt: () => "system",
    });
    let error: unknown = null;
    try {
      await controller.beforeModelCallHook(thread.id, {
        wakeId: "wake-candidates", reason: "user", triggerMessageId: null
      });
    } catch (err) {
      error = err;
    }
    // Ordered by the attempt, not by listLlmCalls: a fallback starts in the same
    // millisecond its predecessor failed, and the list breaks created_at ties
    // on a random id.
    const position = (m: any) => (m?.candidateIndex ?? 0) * 10 + (m?.attempt ?? 1);
    const calls = llmCallDetails(store, 50)
      .filter((call) => call.purpose === "agent_compression")
      .map((call) => ({ provider: call.provider, status: call.status, metadata: call.metadata, ttftMs: call.ttftMs }))
      .sort((a, b) => position(a.metadata) - position(b.metadata));
    const summary = allMessages(agentStore, thread.id).find((m) => m.source === "compression");
    return { env, error, calls, primary, fallback, summary };
  }

  test("a second empty summary moves on to the fallback", async () => {
    const r = await compressWith(
      [{ text: "", finishReason: "stop" }, { text: " ", finishReason: "stop" }, { text: "never", finishReason: "stop" }],
      [{ text: "fallback summary", finishReason: "stop" }]
    );
    expect(r.error).toBe(null);
    expect([r.primary.callsMade, r.fallback.callsMade]).toEqual([2, 1]);
    // A reply came on the second try, only blank: its record keeps when it started.
    expect(r.calls[1]!.ttftMs === null ? null : "timed").toBe("timed");
  });
});

// ── a compaction started by hand (the /compact command) ──────────────────

/** A controller wired as the runtime wires it: a real wake lock behind holdThread. */
function manualController(
  env: ReturnType<typeof freshStoresEnv>,
  model: ReturnType<typeof createMockLLM>,
  systemPrompt = "system",
  stepPromptForThread?: (threadId: string) => StepPrompt | Promise<StepPrompt>
) {
  const lock = new WakeLock();
  const events: Array<{ name: string; data: Record<string, unknown> }> = [];
  const released: string[] = [];
  const extracted: string[][] = [];
  const recorder = new AgentLlmCallRecorder({
    store: null, provider: "mock", model: "mock", baseURL: "", apiMode: ""
  });
  const controller = createAgentCompressionController({
    config: configWithThreshold(50_000),
    store: env.store,
    agentStore: env.agentStore,
    extractWindow: (_threadId, _trigger, messages) => { extracted.push(messages.map((m) => m.id)); },
    cursors: { resetThread: () => {} },
    sse: stub<AgentSseEmitter>({
      emit: (name: string, data: unknown) => { events.push({ name, data: data as Record<string, unknown> }); }
    }),
    compressionForThread: () => ({ supportsReasoning: undefined, model, provider: "mock", recorder }),
    buildSystemPrompt: () => systemPrompt,
    holdThread: (threadId) => {
      const release = lock.tryAcquire(threadId);
      return release ? () => { release(); released.push(threadId); } : null;
    },
    ...(stepPromptForThread ? { stepPromptForThread } : {})
  });
  return { controller, lock, events, released, extracted };
}
/** Until the compaction lets the thread go. */
async function letGo(lock: WakeLock, threadId: string): Promise<void> {
  for (let i = 0; i < 400 && lock.isHeld(threadId); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}
const oneSummary = () => createMockLLM([
  { text: "the gist", finishReason: "stop", usage: { promptTokens: 25, completionTokens: 5 } }
], { mode: "stream" });
/** A thread worth compacting: an old question, its answer, and a new request. */
function seedCompactable(agentStore: ReturnType<typeof freshStoresEnv>["agentStore"], title: string) {
  const thread = agentStore.createManagerThread(title);
  const old = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "old ".repeat(2_000) } });
  const reply = agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "answer", toolCalls: [] } });
  const latest = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "latest request" } });
  return { thread, old, reply, latest };
}

// The provider's count of the last step is what the boundary's size starts
// from, whichever kind of step it was: a wake's, a subagent's or a page
// subagent's. What was added since is estimated on top, as at the gate.
const lastSteps: { name: string; purpose: string; inputTokens: number }[] = [
  {
    name: "compactNow: the boundary's size is the provider's count plus what was added since, as at the gate",
    purpose: "agent_wake_step",
    inputTokens: 8473
  },
  {
    name: "compactNow: a subagent's last step is the provider's count to go by, as any wake step's",
    purpose: "subagent_step",
    inputTokens: 8473
  },
  {
    name: "compactNow: a page subagent's last step is the provider's count to go by too",
    purpose: "page_subagent_step",
    inputTokens: 9120
  }
];

test.each(lastSteps)("$name", async ({ purpose, inputTokens }) => {
  const env = freshStoresEnv(`md-cmp-manual-${purpose}-`);
  const { thread, reply, latest } = seedCompactable(env.agentStore, purpose);
  const at = new Date().toISOString();
  env.store.db.prepare(`
      insert into llm_calls (id, purpose, scope_type, scope_id, status, input_tokens, metadata_json, started_at, finished_at, created_at, updated_at)
      values (?, ?, 'agent_thread', ?, 'succeeded', ?, ?, ?, ?, ?, ?)
    `).run(`call_${purpose}`, purpose, thread.id, inputTokens, JSON.stringify({ promptMaxSeq: reply.seq }), at, at, at, at);
  const m = manualController(env, oneSummary());

  expect(m.controller.compactNow(thread.id)).toBe("started");
  await letGo(m.lock, thread.id);

  const summary = contentOf(allMessages(env.agentStore, thread.id).filter((x) => x.content.type === "summary").at(-1)!, "summary");
  expect(summary.tokensBefore).toBe(inputTokens + estimateMessagesTokens([latest]));
});

describe("compression on the prompt of the thread's next step", () => {
  /** A thread one step in, then a second wake whose gate compacts first: the
   *  model's calls are the first step, the compaction, and the step after. */
  async function compactBeforeSecondStep(
    meta: NonNullable<WakeLlmCandidate["meta"]>,
    script: Parameters<typeof createMockLLM>[0],
    opts: { stepPromptFails?: boolean; cacheSeal?: { shortMarksFor(c: WakeLlmCandidate): boolean; noteCallStarted(t: string): void; noteStepSucceeded(): void; noteStepFailed(): void; noteStepNotCalled(): void; noteCompacted(t: string): void } } = {}
  ) {
    const env = freshStoresEnv("md-cmp-step-");
    const { store, agentStore } = env;
    const ran: string[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "echo", description: "Echo",
      parameters: z.object({ text: z.string() }),
      handler: async ({ text }) => { ran.push(text); return { echoed: text }; }
    });
    const dispatcher = new ToolDispatcher(registry);
    const model = createMockLLM(script, { mode: "stream" });
    let threshold = 1_000_000;
    let systemPrompt = "the prompt it was born with";
    const recorder = new AgentLlmCallRecorder({
      store: null, provider: "mock", model: "mock", baseURL: "", apiMode: ""
    });
    let scheduler: WakeScheduler | null = null;
    const controller = createAgentCompressionController({
      config: configWithThreshold(threshold),
      getConfig: () => configWithThreshold(threshold),
      store, agentStore,
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      sse: stub<AgentSseEmitter>({ emit: () => {} }),
      compressionForThread: () => ({ supportsReasoning: undefined, model, provider: meta.provider ?? "mock", recorder }),
      buildSystemPrompt: () => systemPrompt,
      stepPromptForThread: opts.stepPromptFails
        ? () => { throw new Error("current agent model candidates do not support image input"); }
        : (threadId) => scheduler!.stepPromptFor(threadId),
      ...(opts.cacheSeal ? { cacheSeal: opts.cacheSeal } : {})
    });
    const wakes = createTestWakeScheduler({
      agentStore,
      buildSystemPrompt: () => systemPrompt,
      toolDispatcherForThread: () => dispatcher,
      llmModel: model,
      llmForThread: () => ({ model, candidates: [{ model, meta }] }),
      beforeModelCallHook: (threadId, info) => controller.beforeModelCallHook(threadId, info),
      ...(opts.cacheSeal ? { cacheSeal: opts.cacheSeal } : {})
    });
    scheduler = wakes.scheduler;
    const thread = agentStore.createManagerThread("step prompt");
    const first = agentStore.appendMessage({
      threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "old ".repeat(2_000) }
    });
    await wakes.wakeAndWait(thread.id, "user", first.id);
    // The template has changed since, and the second wake's gate compacts.
    systemPrompt = "today's prompt";
    threshold = 10;
    const second = agentStore.appendMessage({
      threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "latest request" }
    });
    await wakes.wakeAndWait(thread.id, "user", second.id);
    const summary = allMessages(agentStore, thread.id).filter((m) => m.content.type === "summary").at(-1);
    return {
      thread, model, ran,
      messages: allMessages(agentStore, thread.id),
      summary: summary ? contentOf(summary, "summary").summary : null
    };
  }

  const answers = [
    { text: "first answer", finishReason: "stop" as const },
    { text: "the gist", finishReason: "stop" as const },
    { text: "second answer", finishReason: "stop" as const }
  ];
  /** The provider options with the reasoning summary request left out. */
  const withoutSummaryRequest = (options: SharedV3ProviderOptions | undefined) =>
    options?.openai ? { ...options, openai: { ...options.openai, reasoningSummary: undefined } } : options;

  const models: { name: string; meta: NonNullable<WakeLlmCandidate["meta"]>; marked: boolean }[] = [
    {
      name: "an Anthropic model: the compaction's prompt starts with the step before's, cache marks and all",
      meta: { provider: "anthropic", model: "claude-opus-5-5" },
      marked: true
    },
    {
      name: "a custom provider's model: the compaction keeps the steps' prompt, cache key and session headers",
      meta: { provider: "openai-compatible", providerType: "custom", model: "gpt-6.1-sol" },
      marked: false
    }
  ];
  test.each(models)("$name", async ({ meta, marked }) => {
    const r = await compactBeforeSecondStep(meta, answers);
    expect(r.summary).toBe("the gist");
    expect(r.model.streamCalls).toHaveLength(3);
    const [step, compaction, after] = r.model.streamCalls as [typeof r.model.streamCalls[0], typeof r.model.streamCalls[0], typeof r.model.streamCalls[0]];

    // What the step before sent is where the compaction's prompt starts: the
    // system prompt the steps were sent with first, the history after it.
    expect(compaction.prompt.slice(0, step.prompt.length)).toEqual(step.prompt);
    expect(compaction.prompt[0]).toMatchObject({ role: "system", content: "the prompt it was born with" });
    if (marked) {
      expect(step.prompt[0]!.providerOptions).toEqual({ anthropic: { cacheControl: ANTHROPIC_CACHE_CONTROL } });
      expect(step.prompt.at(-1)!.providerOptions).toEqual({ anthropic: { cacheControl: ANTHROPIC_CACHE_CONTROL } });
    }
    // Then what came since (the reply, the new request), and the compaction prompt last.
    expect(compaction.prompt.length).toBeGreaterThan(step.prompt.length + 2);
    const ask = compaction.prompt.at(-1)!;
    expect(ask.role).toBe("user");
    expect(JSON.stringify(ask.content)).toContain("Answer with the summary itself, as text; do not call any tools.");

    // Sent as a step is: the same tools, tool choice, provider options,
    // headers and reasoning; only the reasoning summary is not asked for.
    expect(compaction.tools?.map((tool) => tool.name)).toEqual(["echo"]);
    expect(compaction.tools).toEqual(step.tools);
    expect(compaction.toolChoice).toEqual(step.toolChoice);
    expect(compaction.headers).toEqual(step.headers);
    expect(compaction.reasoning).toEqual(step.reasoning);
    expect(withoutSummaryRequest(compaction.providerOptions)).toEqual(withoutSummaryRequest(step.providerOptions));
    if (meta.providerType === "openai-compatible") {
      expect(compaction.providerOptions?.openai).toMatchObject({ promptCacheKey: r.thread.id, reasoningSummary: null });
      expect(compaction.headers).toMatchObject({ "x-session-id": r.thread.id });
    }

    // The step after goes on with today's prompt.
    expect(after.prompt[0]).toMatchObject({ role: "system", content: "today's prompt" });
  });

});

// A compaction model that needs its reasoning back (DeepSeek on the Open
// Responses package) gets the placeholder on a step another model wrote;
// a GPT candidate of the same compaction does not.
test("each candidate gets its own placeholder rule", async () => {
  const env = freshStoresEnv("md-cmp-placeholder-");
  const { store, agentStore } = env;
  const thread = agentStore.getOrCreateThread("manager", null);
  agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "old ".repeat(90_000) } });
  agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "", toolCalls: [{ toolCallId: "call-other", toolName: "bash", args: { command: "pwd" } }], writtenBy: { provider: "kilo", model: "vendor/other" } } as never });
  agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "tool", content: { type: "tool_result", toolCallId: "call-other", toolName: "bash", result: "/p" } } as never);
  agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "latest request" } });
  const gpt = createMockLLM([{ text: "", finishReason: "error" }], { mode: "stream", provider: "openai.responses", modelId: "openai/gpt-6.1-sol" });
  const deepseek = createMockLLM([{ text: "summary", finishReason: "stop" }], { mode: "stream", provider: "openResponses.responses", modelId: "deepseek/deepseek-flash" });
  const recorder = new AgentLlmCallRecorder({ store, provider: "openai-compatible", model: "m", baseURL: "", apiMode: "streamText" });
  const controller = createAgentCompressionController({
    config: configWithThreshold(10), store, extractWindow: () => {}, agentStore, cursors: { resetThread: () => {} },
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    compressionForThread: () => ({
      supportsReasoning: undefined, model: gpt, provider: "openai-compatible", recorder,
      candidates: [
        { model: gpt, provider: "openai-compatible", reasoningEffort: "medium", supportsReasoning: undefined, recorder },
        { model: deepseek, provider: "openai-compatible", reasoningEffort: "medium", supportsReasoning: undefined, recorder }
      ]
    }),
    buildSystemPrompt: () => "system"
  });
  await controller.beforeModelCallHook(thread.id, { wakeId: "wake-ph", reason: "user", triggerMessageId: null });
  const placeholders = (model: { calls: Array<{ options: { prompt: Array<{ role: string; content: unknown }> } }> }) =>
    model.calls[0]!.options.prompt.filter((m) => m.role === "assistant" && Array.isArray(m.content) && JSON.stringify((m.content as unknown[])[0]) === JSON.stringify({ type: "reasoning", text: " " })).length;
  expect([gpt.callsMade, deepseek.callsMade]).toEqual([1, 1]);
  expect([placeholders(gpt as never), placeholders(deepseek as never)]).toEqual([0, 1]);
  expect((store.db.prepare("select count(*) as n from llm_calls where purpose = 'agent_compression'").get() as { n: number }).n).toBe(2);
});

// ── an idle compaction ───────────────────────────────────────────────────

/** Two candidates on the thread's step prompt: the cache is warm on the second. */
function idleSetup(opts: { warmScript?: Parameters<typeof createMockLLM>[0]; noPrompt?: boolean } = {}) {
  const env = freshStoresEnv("md-cmp-idle-");
  const seeded = seedCompactable(env.agentStore, "project-1 3.22 release");
  const cold = createMockLLM([{ text: "the gist", finishReason: "stop" }], { mode: "stream" });
  const warm = createMockLLM(opts.warmScript ?? [{ text: "the gist", finishReason: "stop", usage: { promptTokens: 25, completionTokens: 5 } }], { mode: "stream" });
  const route = createMockLLM([{ text: "the gist", finishReason: "stop" }], { mode: "stream" });
  const warmRecorder = new AgentLlmCallRecorder({ store: env.store, provider: "anthropic", model: "anthropic/claude-sonnet-5-5", baseURL: "", apiMode: "streamText" });
  const a: WakeLlmCandidate = { model: cold, meta: { provider: "anthropic", providerName: "provider-1", model: "anthropic/claude-sonnet-5-5", reasoningEffort: "low" } };
  const b: WakeLlmCandidate = { model: warm, meta: { provider: "anthropic", providerName: "provider-1", model: "anthropic/claude-sonnet-5-5", reasoningEffort: "high" }, llmCallRecorder: warmRecorder };
  const history = [{ role: "user" as const, content: "Draft the notes" }];
  const prompt: StepPrompt = { tools: {}, systemContent: "system", system: "system", candidates: [a, b], messagesFor: () => history, messages: history, promptMaxSeq: 3 };
  const m = manualController(env, route, "system", () => {
    if (opts.noPrompt) throw new Error("no candidate takes the step's prompt");
    return prompt;
  });
  const only = (c: WakeLlmCandidate) => c === b;
  return { env, ...seeded, m, cold, warm, route, only };
}

test("compactIdle: when the warm model fails it gives up: no other model, no compaction route", async () => {
  const t = idleSetup({ warmScript: [{ error: new Error("Bad request: the request was refused") }] });
  const before = t.env.agentStore.getActiveMessages(t.thread.id).map((msg) => msg.id);
  expect(t.m.controller.compactIdle(t.thread.id, { only: t.only, minTokens: 100, idleMinutes: 55 })).toBe("started");
  await letGo(t.m.lock, t.thread.id);
  expect(t.m.controller.isCompacting(t.thread.id)).toBe(false);
  expect([t.cold.calls.length, t.route.calls.length]).toEqual([0, 0]);
  expect(t.m.events.find((e) => e.name === "agentCompressionFailed")?.data.reason).toBe("idle");
  expect(t.env.agentStore.getActiveMessages(t.thread.id).map((msg) => msg.id)).toEqual(before);
  t.env.cleanup();
});

test("compactIdle: with no step prompt it gives up without calling any model", async () => {
  const t = idleSetup({ noPrompt: true });
  expect(t.m.controller.compactIdle(t.thread.id, { only: t.only, minTokens: 100, idleMinutes: 55 })).toBe("started");
  await letGo(t.m.lock, t.thread.id);
  expect([t.cold.calls.length, t.warm.calls.length, t.route.calls.length]).toEqual([0, 0, 0]);
  t.env.cleanup();
});
