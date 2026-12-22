import { describe, expect, test } from "bun:test";
import type { LanguageModel } from "ai";
import { createAgentCompressionController } from "../src/server/runtime/agent-compression-controller.js";
import {
  selectFastColdCompactionCandidates,
  type CompressionCandidate
} from "../src/server/runtime/agent-compression-planning.js";
import { createAgentModelRouter } from "../src/server/runtime/agent-model-router.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import type { StepPrompt } from "../src/server/modules/agent/wake-loop.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import type { Config } from "../src/server/config.js";
import { loadConfig } from "../src/server/config.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { freshAgentEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { llmCallDetails } from "./helpers/llm-calls.js";

const fresh = () => freshAgentEnv("md-cold-fast-");
const configWithThreshold = (compressionThresholdTokens: number) =>
  stub<Config>({ agent: stub<Config["agent"]>({ compressionThresholdTokens }) });
const noopSse = stub<AgentSseEmitter>({ emit() {} });
const tinyPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makeTextModel(
  modelId: string,
  handler: (options: { prompt?: unknown }) => Promise<string> | string
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "mock",
    modelId,
    supportedUrls: {},
    async doGenerate(options: { prompt?: unknown }) {
      const text = await handler(options);
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 }
        },
        warnings: []
      };
    },
    async doStream(options: { prompt?: unknown }) {
      const text = await handler(options);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t0" });
            controller.enqueue({ type: "text-delta", id: "t0", delta: text });
            controller.enqueue({ type: "text-end", id: "t0" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 10, text: 10, reasoning: 0 }
              }
            });
            controller.close();
          }
        })
      };
    }
  } as unknown as LanguageModel;
}

function makeRecorder(store: ReturnType<typeof fresh>["store"], providerName: string, model: string) {
  return new AgentLlmCallRecorder({
    store,
    provider: "openai-compatible",
    providerId: providerName,
    providerName,
    model,
    baseURL: "https://example.test/v1",
    apiMode: "streamText"
  });
}

function makeCandidate(
  store: ReturnType<typeof fresh>["store"],
  opts: {
    providerName: string;
    model: string;
    handler: (options: { prompt?: unknown }) => Promise<string> | string;
    supportsImageInput?: boolean;
    supportsToolResultImages?: boolean;
    contextWindowTokens?: number;
    provider?: string;
  }
): CompressionCandidate {
  return {
    model: makeTextModel(opts.model, opts.handler),
    provider: opts.provider ?? "openai-compatible",
    supportsReasoning: false,
    ...(opts.supportsImageInput !== undefined ? { supportsImageInput: opts.supportsImageInput } : {}),
    ...(opts.supportsToolResultImages !== undefined ? { supportsToolResultImages: opts.supportsToolResultImages } : {}),
    ...(opts.contextWindowTokens !== undefined ? { contextWindowTokens: opts.contextWindowTokens } : {}),
    recorder: makeRecorder(store, opts.providerName, opts.model)
  };
}

function makeStepPrompt(
  candidates: Array<{
    providerName: string;
    model: string;
    handler: (options: { prompt?: unknown }) => Promise<string> | string;
    supportsImageInput?: boolean;
    supportsToolResultImages?: boolean;
    store: ReturnType<typeof fresh>["store"];
  }>
): StepPrompt {
  const wakeCandidates: WakeLlmCandidate[] = candidates.map((c) => ({
    model: makeTextModel(c.model, c.handler),
    meta: {
      provider: "openai-compatible",
      providerName: c.providerName,
      model: c.model,
      supportsReasoning: false
    },
    ...(c.supportsImageInput !== undefined ? { supportsImageInput: c.supportsImageInput } : {}),
    ...(c.supportsToolResultImages !== undefined ? { supportsToolResultImages: c.supportsToolResultImages } : {}),
    llmCallRecorder: makeRecorder(c.store, c.providerName, c.model)
  }));
  return {
    tools: {},
    systemContent: "system prompt",
    system: "system prompt",
    candidates: wakeCandidates,
    messagesFor: () => [{ role: "user", content: "history" }],
    messages: [{ role: "user", content: "history" }],
    promptMaxSeq: 10
  };
}

function makeAcpTarget(providerName: string, model: string): ResolvedProviderConfig {
  return {
    provider: "acp",
    providerType: "acp",
    providerName,
    model,
    modelRef: `${providerName}/${model}`,
    apiKey: "",
    baseURL: "",
    organizationId: "",
    reasoningEffort: "medium",
    serviceTier: "",
    acp: { command: "fake-acp", args: [] }
  };
}

describe("selectFastColdCompactionCandidates", () => {
  test("enforces declared context window headroom while allowing unset windows", () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "payload ".repeat(20_000) }
    });
    const messages = agentStore.getActiveMessages(thread.id);

    const tooSmall = makeCandidate(store, {
      providerName: "fast-small",
      model: "small-32k",
      contextWindowTokens: 32_768,
      handler: () => "small"
    });
    const bigEnough = makeCandidate(store, {
      providerName: "fast-big",
      model: "big-256k",
      contextWindowTokens: 256_000,
      handler: () => "big"
    });
    const unknownWindow = makeCandidate(store, {
      providerName: "fast-unset",
      model: "deepseek-flash",
      handler: () => "unset"
    });
    const duplicate = makeCandidate(store, {
      providerName: "fast-big",
      model: "big-256k",
      contextWindowTokens: 256_000,
      handler: () => "dup"
    });
    const acpStep = makeCandidate(store, {
      providerName: "acp-fast",
      model: "acp-model",
      provider: "acp",
      handler: () => "acp"
    });

    const selected = selectFastColdCompactionCandidates({
      candidates: [tooSmall, bigEnough, unknownWindow, duplicate, acpStep],
      messages,
      systemContent: "system",
      compactPrompt: "summarize"
    });

    expect(selected.map((c) => c.recorder.modelRef())).toEqual([
      "fast-big/big-256k",
      "fast-unset/deepseek-flash"
    ]);
  });

  test("allows text-only fast models for already-answered historical images, but requires vision for unanswered current-turn images", () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "Check this screenshot",
        attachments: [{ type: "image", id: "img_1", mediaType: "image/png", data: tinyPngBase64, sizeBytes: 68 }]
      }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: { type: "assistant", text: "I see a 502 error on line 42." }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Now check the retry config." }
    });

    const textOnly = makeCandidate(store, {
      providerName: "fast-text",
      model: "text-only-fast",
      supportsImageInput: false,
      supportsToolResultImages: false,
      handler: () => "text-only"
    });
    const visionUserOnly = makeCandidate(store, {
      providerName: "fast-vision-chat",
      model: "vision-no-tool-img",
      supportsImageInput: true,
      supportsToolResultImages: false,
      handler: () => "vision-user"
    });
    const visionFull = makeCandidate(store, {
      providerName: "fast-vision-full",
      model: "vision-full",
      supportsImageInput: true,
      supportsToolResultImages: true,
      handler: () => "vision-full"
    });

    // Historical image already answered -> text-only fast candidate is eligible.
    const answeredMessages = agentStore.getActiveMessages(thread.id);
    expect(
      selectFastColdCompactionCandidates({
        candidates: [textOnly, visionUserOnly, visionFull],
        messages: answeredMessages,
        systemContent: "system",
        compactPrompt: "summarize"
      }).map((c) => c.recorder.modelRef())
    ).toEqual([
      "fast-text/text-only-fast",
      "fast-vision-chat/vision-no-tool-img",
      "fast-vision-full/vision-full"
    ]);

    // Unanswered user image in current turn -> text-only skipped, vision candidates kept.
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "What about this new screenshot?",
        attachments: [{ type: "image", id: "img_2", mediaType: "image/png", data: tinyPngBase64, sizeBytes: 68 }]
      }
    });
    expect(
      selectFastColdCompactionCandidates({
        candidates: [textOnly, visionUserOnly, visionFull],
        messages: agentStore.getActiveMessages(thread.id),
        systemContent: "system",
        compactPrompt: "summarize"
      }).map((c) => c.recorder.modelRef())
    ).toEqual([
      "fast-vision-chat/vision-no-tool-img",
      "fast-vision-full/vision-full"
    ]);

    // Mid-turn tool call + unanswered view_image_result -> requires supportsToolResultImages too.
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        toolCalls: [{ toolCallId: "tc_1", toolName: "view_image", args: { path: "a.png" } }]
      }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "tool",
      source: "self",
      content: {
        type: "tool_result",
        toolCallId: "tc_1",
        toolName: "view_image",
        result: {
          type: "view_image_result",
          message: "Loaded a.png",
          image: {
            type: "image",
            id: "timg_1",
            name: "a.png",
            displayPath: "a.png",
            mediaType: "image/png",
            data: tinyPngBase64,
            sizeBytes: 68
          }
        }
      }
    });
    expect(
      selectFastColdCompactionCandidates({
        candidates: [textOnly, visionUserOnly, visionFull],
        messages: agentStore.getActiveMessages(thread.id),
        systemContent: "system",
        compactPrompt: "summarize"
      }).map((c) => c.recorder.modelRef())
    ).toEqual(["fast-vision-full/vision-full"]);
  });
});

describe("modelRouter.coldCompactionFastCandidates", () => {
  test("returns empty when fastRouteSet is false and returns native fast candidates with window/vision metadata when set", () => {
    const { store, dir } = fresh();
    const baseConfig = loadConfig(dir);
    const configUnset: Config = {
      ...baseConfig,
      agent: { ...baseConfig.agent, fastRouteSet: false }
    };
    const routerUnset = createAgentModelRouter({
      config: () => configUnset,
      providers: () => createAgentRuntimeProviders(configUnset),
      recorders: () => createAgentRuntimeLlmRecorders({ config: configUnset, store }),
      store,
      scopeOf: () => "personal",
      parentOf: () => undefined
    });
    expect(routerUnset.coldCompactionFastCandidates()).toEqual([]);

    const configSet: Config = {
      ...baseConfig,
      models: {
        ...baseConfig.models,
        providers: {
          ...baseConfig.models.providers,
          fastProxy: {
            type: "openai-compatible",
            apiKey: "test-key",
            baseURL: "https://fast.example.test/v1",
            models: [
              { id: "deepseek-flash", input: ["text", "image"] },
              { id: "small-text", input: ["text"], contextWindowTokens: 64_000 }
            ]
          },
          fastAcp: {
            type: "acp",
            apiKey: "",
            baseURL: "",
            acp: { command: "fake-acp", args: [] },
            models: [{ id: "acp-fast", input: ["text"] }]
          }
        }
      },
      agent: {
        ...baseConfig.agent,
        fastRouteSet: true,
        fast: {
          provider: "openai-compatible",
          providerType: "openai-compatible",
          providerName: "fastProxy",
          model: "deepseek-flash",
          modelRef: "fastProxy/deepseek-flash",
          apiKey: "test-key",
          baseURL: "https://fast.example.test/v1",
          organizationId: "",
          reasoningEffort: "low",
          serviceTier: ""
        },
        fastFallbacks: [
          makeAcpTarget("fastAcp", "acp-fast"),
          {
            provider: "openai-compatible",
            providerType: "openai-compatible",
            providerName: "fastProxy",
            model: "small-text",
            modelRef: "fastProxy/small-text",
            apiKey: "test-key",
            baseURL: "https://fast.example.test/v1",
            organizationId: "",
            reasoningEffort: "low",
            serviceTier: ""
          }
        ]
      }
    };
    const routerSet = createAgentModelRouter({
      config: () => configSet,
      providers: () => createAgentRuntimeProviders(configSet),
      recorders: () => createAgentRuntimeLlmRecorders({ config: configSet, store }),
      store,
      scopeOf: () => "personal",
      parentOf: () => undefined
    });

    const candidates = routerSet.coldCompactionFastCandidates();
    expect(candidates.map((c) => ({
      ref: c.recorder.modelRef(),
      window: c.contextWindowTokens,
      image: c.supportsImageInput
    }))).toEqual([
      { ref: "fastProxy/deepseek-flash", window: undefined, image: true },
      { ref: "fastProxy/small-text", window: 64_000, image: false }
    ]);
  });
});

describe("cold compaction fast route in AgentCompressionController", () => {
  test("warm ACP compaction does not invoke fast candidates", async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "msg ".repeat(1_000) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "done" } });

    const calls: string[] = [];
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    const routeFallback = makeCandidate(store, {
      providerName: "cindy",
      model: "gemini-4-neon",
      handler: () => { calls.push("cindy"); return "cindy summary"; }
    });
    const fastCandidate = makeCandidate(store, {
      providerName: "llm-proxy",
      model: "deepseek-flash",
      handler: () => { calls.push("fast"); return "fast summary"; }
    });

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...routeFallback, candidates: [routeFallback] }),
      fastColdCompactionCandidates: () => [fastCandidate],
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} },
      acpCompaction: {
        planForThread: () => ({
          steps: [
            { kind: "acp", target: acpTarget, supportsImageInput: true },
            { kind: "native", modelRef: "cindy/gemini-4-neon" }
          ],
          targets: [acpTarget],
          preferColdNativeFallback: true
        }),
        compactSession: async () => {
          calls.push("acp");
          return { summaryText: "warm acp summary" };
        }
      }
    });

    const result = await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(result.historyChanged).toBe(true);
    expect(calls).toEqual(["acp"]);
  });

  test("ACP failure prefers eligible fast candidate before expensive route fallback and records coldCompactionFastRoute", async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "old context ".repeat(500) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "reply" } });

    const calls: string[] = [];
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    const routeFallback = makeCandidate(store, {
      providerName: "cindy",
      model: "gemini-4-neon",
      handler: () => { calls.push("cindy"); return "cindy summary"; }
    });
    const fastCandidate = makeCandidate(store, {
      providerName: "llm-proxy",
      model: "deepseek-flash",
      handler: () => { calls.push("fast"); return "fast cold summary"; }
    });

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...routeFallback, candidates: [routeFallback] }),
      fastColdCompactionCandidates: () => [fastCandidate],
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} },
      acpCompaction: {
        planForThread: () => ({
          steps: [
            { kind: "acp", target: acpTarget, supportsImageInput: true },
            { kind: "native", modelRef: "cindy/gemini-4-neon" }
          ],
          targets: [acpTarget],
          preferColdNativeFallback: true
        }),
        compactSession: async () => {
          calls.push("acp");
          throw new Error("prompt exceeds 180KB");
        }
      }
    });

    const result = await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(result.historyChanged).toBe(true);
    expect(calls).toEqual(["acp", "fast"]);

    const rows = llmCallDetails(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.model).toBe("deepseek-flash");
    expect(rows[0]!.metadata?.coldCompactionFastRoute).toBe(true);
    expect(rows[0]!.metadata?.fallbackAttempt).toBe(true);
  });

  test("paused ACP-only route skips paused ACP for healthy fast candidate, and retries paused ACP if fast fails", async () => {
    const { store, agentStore } = fresh();
    const pauses = new ModelPauses({ now: () => 1_000_000 });
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    for (let i = 0; i < 3; i++) {
      const check = pauses.begin(acpTarget.modelRef);
      pauses.end(acpTarget.modelRef, check, {
        error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 })
      });
    }
    expect(pauses.blockedUntil(acpTarget.modelRef)).not.toBeNull();

    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "history ".repeat(400) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "done" } });

    const calls: string[] = [];
    let failFast = false;
    const fastCandidate = makeCandidate(store, {
      providerName: "llm-proxy",
      model: "deepseek-flash",
      handler: () => {
        calls.push("fast");
        if (failFast) throw new Error("context_length_exceeded");
        return "fast summary";
      }
    });

    const makeController = () =>
      createAgentCompressionController({
        config: configWithThreshold(50),
        modelPauses: pauses,
        store,
        agentStore,
        sse: noopSse,
        compressionForThread: () => ({ ...fastCandidate, candidates: [] }),
        fastColdCompactionCandidates: () => [fastCandidate],
        buildSystemPrompt: () => "system",
        extractWindow() {},
        cursors: { resetThread() {} },
        acpCompaction: {
          planForThread: () => ({
            steps: [{ kind: "acp", target: acpTarget, supportsImageInput: true }],
            targets: [acpTarget],
            preferColdNativeFallback: true
          }),
          compactSession: async () => {
            calls.push("paused-acp");
            return { summaryText: "acp last resort" };
          }
        }
      });

    // 1. Healthy fast candidate skips the paused ACP model entirely.
    await makeController().beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["fast"]);

    // 2. When fast fails, the pause-skipped ACP model is still retried as last resort.
    calls.length = 0;
    failFast = true;
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "more ".repeat(400) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "done again" } });
    await makeController().beforeModelCallHook(thread.id, { wakeId: "w2", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["fast", "paused-acp"]);
  });

  test("interleaved mixed route preserves warm stepPrompt cache for a fast model in a later segment", async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "work ".repeat(400) } });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "done on B",
        writtenBy: { provider: "fast-b", model: "model-b" }
      }
    });

    const calls: string[] = [];
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    const nativeA = makeCandidate(store, {
      providerName: "primary-a",
      model: "model-a",
      handler: () => {
        calls.push("native-a");
        throw new Error("primary-a unavailable");
      }
    });
    const nativeB = makeCandidate(store, {
      providerName: "fast-b",
      model: "model-b",
      handler: () => {
        calls.push("native-b-cold");
        return "cold summary";
      }
    });
    const stepPrompt = makeStepPrompt([
      {
        providerName: "fast-b",
        model: "model-b",
        store,
        handler: () => {
          calls.push("native-b-warm");
          return "warm summary";
        }
      }
    ]);

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...nativeA, candidates: [nativeA, nativeB] }),
      fastColdCompactionCandidates: () => [nativeB],
      stepPromptForThread: () => stepPrompt,
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} },
      acpCompaction: {
        planForThread: () => ({
          steps: [
            { kind: "native", modelRef: "primary-a/model-a" },
            { kind: "acp", target: acpTarget, supportsImageInput: true },
            { kind: "native", modelRef: "fast-b/model-b" }
          ],
          targets: [],
          trailingTargets: [acpTarget],
          preferColdNativeFallback: false
        }),
        compactSession: async () => {
          calls.push("acp");
          throw new Error("acp unavailable");
        }
      }
    });

    await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["native-a", "acp", "native-b-warm"]);
    const rows = llmCallDetails(store);
    const bRow = rows.find((r) => r.model === "model-b");
    expect(bRow?.metadata?.stepPrompt).toBe(true);
    expect(bRow?.metadata?.coldCompactionFastRoute).toBeUndefined();
  });

  test("mixed route starting with cold native candidate marks fallbackAttempt after a failed fast attempt", async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "work ".repeat(400) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "done" } });

    const calls: string[] = [];
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    const nativePrimary = makeCandidate(store, {
      providerName: "primary",
      model: "model-primary",
      handler: () => {
        calls.push("native-primary");
        return "primary rescued";
      }
    });
    const fastCandidate = makeCandidate(store, {
      providerName: "fast",
      model: "deepseek-flash",
      handler: () => {
        calls.push("fast");
        throw new Error("context_length_exceeded");
      }
    });

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...nativePrimary, candidates: [nativePrimary] }),
      fastColdCompactionCandidates: () => [fastCandidate],
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} },
      acpCompaction: {
        planForThread: () => ({
          steps: [
            { kind: "native", modelRef: "primary/model-primary" },
            { kind: "acp", target: acpTarget, supportsImageInput: true }
          ],
          targets: [],
          trailingTargets: [acpTarget],
          preferColdNativeFallback: false
        }),
        compactSession: async () => {
          calls.push("acp");
          return { summaryText: "acp" };
        }
      }
    });

    await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["fast", "native-primary"]);
    const rows = llmCallDetails(store);
    const primaryRow = rows.find((r) => r.model === "model-primary");
    expect(primaryRow?.metadata?.fallbackAttempt).toBe(true);
    expect(primaryRow?.metadata?.candidateIndex).toBe(1);
  });

  test("mixed route preserves original native order when fastColdCompactionCandidates returns empty", async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "work ".repeat(400) } });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "done on B",
        writtenBy: { provider: "prov-b", model: "model-b" }
      }
    });

    const calls: string[] = [];
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    const nativeA = makeCandidate(store, {
      providerName: "prov-a",
      model: "model-a",
      handler: () => { calls.push("native-a"); return "a summary"; }
    });
    const nativeB = makeCandidate(store, {
      providerName: "prov-b",
      model: "model-b",
      handler: () => { calls.push("native-b"); return "b summary"; }
    });
    const stepPrompt = makeStepPrompt([
      { providerName: "prov-a", model: "model-a", store, handler: () => { calls.push("step-a"); return "step a"; } },
      { providerName: "prov-b", model: "model-b", store, handler: () => { calls.push("step-b"); return "step b"; } }
    ]);

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...nativeA, candidates: [nativeA, nativeB] }),
      fastColdCompactionCandidates: () => [],
      stepPromptForThread: () => stepPrompt,
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} },
      acpCompaction: {
        planForThread: () => ({
          steps: [
            { kind: "native", modelRef: "prov-a/model-a" },
            { kind: "native", modelRef: "prov-b/model-b" },
            { kind: "acp", target: acpTarget, supportsImageInput: true }
          ],
          targets: [],
          trailingTargets: [acpTarget],
          preferColdNativeFallback: false
        }),
        compactSession: async () => { calls.push("acp"); return { summaryText: "acp" }; }
      }
    });

    await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["step-a"]);
  });

  test("pause-skipped warm native model in mixed route stays excluded from cold fast pass and retries warm on stepPrompt", async () => {
    const { store, agentStore } = fresh();
    const pauses = new ModelPauses({ now: () => 1_000_000 });
    for (let i = 0; i < 3; i++) {
      const check = pauses.begin("warm/model-w");
      pauses.end("warm/model-w", check, {
        error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 })
      });
    }
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "work ".repeat(400) } });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "done on W",
        writtenBy: { provider: "warm", model: "model-w" }
      }
    });

    const calls: string[] = [];
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    const warmW = makeCandidate(store, {
      providerName: "warm",
      model: "model-w",
      handler: () => { calls.push("w-cold"); return "w cold"; }
    });
    const fastF = makeCandidate(store, {
      providerName: "fast",
      model: "model-f",
      handler: () => {
        calls.push("f-cold");
        throw new Error("context_length_exceeded");
      }
    });
    const stepPrompt = makeStepPrompt([
      {
        providerName: "warm",
        model: "model-w",
        store,
        handler: () => { calls.push("w-warm"); return "w warm"; }
      }
    ]);

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      modelPauses: pauses,
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...warmW, candidates: [warmW] }),
      fastColdCompactionCandidates: () => [fastF, warmW],
      stepPromptForThread: () => stepPrompt,
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} },
      acpCompaction: {
        planForThread: () => ({
          steps: [
            { kind: "acp", target: acpTarget, supportsImageInput: true },
            { kind: "native", modelRef: "warm/model-w" }
          ],
          targets: [acpTarget],
          preferColdNativeFallback: true
        }),
        compactSession: async () => {
          calls.push("acp");
          throw new Error("acp down");
        }
      }
    });

    await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["acp", "f-cold", "w-warm"]);
    const rows = llmCallDetails(store);
    const wRow = rows.find((r) => r.model === "model-w");
    expect(wRow?.metadata?.stepPrompt).toBe(true);
    expect(wRow?.metadata?.coldCompactionFastRoute).toBeUndefined();
  });

  test("reordered warm candidate failing in leading native segment attributes subsequent fast call as fallbackAttempt", async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "work ".repeat(400) } });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "done on B",
        writtenBy: { provider: "prov-b", model: "model-b" }
      }
    });

    const calls: string[] = [];
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    const nativeA = makeCandidate(store, {
      providerName: "prov-a",
      model: "model-a",
      handler: () => { calls.push("native-a"); return "a summary"; }
    });
    const nativeB = makeCandidate(store, {
      providerName: "prov-b",
      model: "model-b",
      handler: () => { calls.push("native-b"); throw new Error("invalid request: b failed"); }
    });
    const fastCandidate = makeCandidate(store, {
      providerName: "fast",
      model: "deepseek-flash",
      handler: () => { calls.push("fast"); return "fast summary"; }
    });
    const stepPrompt = makeStepPrompt([
      { providerName: "prov-a", model: "model-a", store, handler: () => { calls.push("step-a"); return "step a"; } },
      { providerName: "prov-b", model: "model-b", store, handler: () => { calls.push("step-b"); throw new Error("invalid request: b failed"); } }
    ]);

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...nativeA, candidates: [nativeA, nativeB] }),
      fastColdCompactionCandidates: () => [fastCandidate],
      stepPromptForThread: () => stepPrompt,
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} },
      acpCompaction: {
        planForThread: () => ({
          steps: [
            { kind: "native", modelRef: "prov-a/model-a" },
            { kind: "native", modelRef: "prov-b/model-b" },
            { kind: "acp", target: acpTarget, supportsImageInput: true }
          ],
          targets: [],
          trailingTargets: [acpTarget],
          preferColdNativeFallback: false
        }),
        compactSession: async () => { calls.push("acp"); return { summaryText: "acp" }; }
      }
    });

    await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["step-b", "fast"]);
    const rows = llmCallDetails(store);
    const fastRow = rows.find((r) => r.model === "deepseek-flash");
    expect(fastRow?.metadata?.fallbackAttempt).toBe(true);
    expect(fastRow?.metadata?.coldCompactionFastRoute).toBe(true);
  });

  test("already-exhausted fast model does not cause a paused trailing ACP fallback to be skipped", async () => {
    const { store, agentStore } = fresh();
    const pauses = new ModelPauses({ now: () => 1_000_000 });
    for (let i = 0; i < 3; i++) {
      const check = pauses.begin("acp/model");
      pauses.end("acp/model", check, {
        error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 })
      });
    }
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "history ".repeat(400) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "done" } });

    const calls: string[] = [];
    const nativeX = makeCandidate(store, {
      providerName: "native",
      model: "x",
      handler: () => {
        calls.push("x");
        throw new Error("context length exceeded");
      }
    });
    const nativeY = makeCandidate(store, {
      providerName: "native",
      model: "y",
      handler: () => {
        calls.push("y");
        throw new Error("context length exceeded");
      }
    });
    const acpTarget = makeAcpTarget("acp", "model");

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      modelPauses: pauses,
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...nativeX, candidates: [nativeX, nativeY] }),
      fastColdCompactionCandidates: () => [nativeY],
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} },
      acpCompaction: {
        planForThread: () => ({
          steps: [
            { kind: "native", modelRef: "native/x" },
            { kind: "acp", target: acpTarget, supportsImageInput: true },
            { kind: "native", modelRef: "native/y" }
          ],
          targets: [],
          trailingTargets: [acpTarget],
          preferColdNativeFallback: false
        }),
        compactSession: async () => {
          calls.push("acp");
          return { summaryText: "recovered by acp" };
        }
      }
    });

    const result = await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(result.historyChanged).toBe(true);
    expect(calls).toEqual(["y", "x", "acp"]);
  });

  test("unset-window fast candidate hitting context_length_exceeded falls back to next fast candidate and then thread route without pausing", async () => {
    const { store, agentStore } = fresh();
    const pauses = new ModelPauses({ now: () => Date.now() });
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "huge transcript ".repeat(500) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "reply" } });

    const calls: string[] = [];
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    const routeFallback = makeCandidate(store, {
      providerName: "cindy",
      model: "gemini-4-neon",
      handler: () => { calls.push("cindy"); return "cindy rescued"; }
    });
    const fast1 = makeCandidate(store, {
      providerName: "fast",
      model: "deepseek-flash",
      handler: () => {
        calls.push("fast1");
        throw new Error("This model's maximum context length is 131072 tokens");
      }
    });
    const fast2 = makeCandidate(store, {
      providerName: "fast",
      model: "kimi-flash",
      handler: () => {
        calls.push("fast2");
        throw new Error("context_length_exceeded: prompt is too long");
      }
    });

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      modelPauses: pauses,
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...routeFallback, candidates: [routeFallback] }),
      fastColdCompactionCandidates: () => [fast1, fast2],
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} },
      acpCompaction: {
        planForThread: () => ({
          steps: [
            { kind: "acp", target: acpTarget, supportsImageInput: true },
            { kind: "native", modelRef: "cindy/gemini-4-neon" }
          ],
          targets: [acpTarget],
          preferColdNativeFallback: true
        }),
        compactSession: async () => {
          calls.push("acp");
          throw new Error("acp failed");
        }
      }
    });

    const result = await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(result.historyChanged).toBe(true);
    // Each fast candidate ran exactly once (no retry on context length rejection), then fell through to cindy.
    expect(calls).toEqual(["acp", "fast1", "fast2", "cindy"]);
    // Context-length rejection is an answered request error, not a provider outage.
    expect(pauses.blockedUntil("fast/deepseek-flash")).toBeNull();
    expect(pauses.blockedUntil("fast/kimi-flash")).toBeNull();
  });

  test("text-only fast cold compaction runs over already-answered historical images but defers to vision route on unanswered images", async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "Old screenshot " + "detail ".repeat(400),
        attachments: [{ type: "image", id: "img_old", mediaType: "image/png", data: tinyPngBase64, sizeBytes: 68 }]
      }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: { type: "assistant", text: "Analyzed old screenshot thoroughly." }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Continue with text task." }
    });

    const calls: string[] = [];
    const acpTarget = makeAcpTarget("agy", "claude-opus");
    const routeVision = makeCandidate(store, {
      providerName: "cindy",
      model: "gemini-4-neon",
      supportsImageInput: true,
      handler: () => { calls.push("cindy-vision"); return "vision summary"; }
    });
    const fastTextOnly = makeCandidate(store, {
      providerName: "fast",
      model: "text-fast",
      supportsImageInput: false,
      supportsToolResultImages: false,
      handler: () => { calls.push("fast-text"); return "fast text summary"; }
    });

    const makeController = () =>
      createAgentCompressionController({
        config: configWithThreshold(50),
        store,
        agentStore,
        sse: noopSse,
        compressionForThread: () => ({ ...routeVision, candidates: [routeVision] }),
        fastColdCompactionCandidates: () => [fastTextOnly],
        buildSystemPrompt: () => "system",
        extractWindow() {},
        cursors: { resetThread() {} },
        acpCompaction: {
          planForThread: () => ({
            steps: [
              { kind: "acp", target: acpTarget, supportsImageInput: true },
              { kind: "native", modelRef: "cindy/gemini-4-neon" }
            ],
            targets: [acpTarget],
            preferColdNativeFallback: true
          }),
          compactSession: async () => {
            calls.push("acp");
            throw new Error("acp down");
          }
        }
      });

    // Case 1: Only historical answered image -> text-only fast candidate handles cold compaction.
    await makeController().beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["acp", "fast-text"]);

    // Case 2: Add unanswered current-turn image -> text-only fast candidate skipped, vision route runs.
    calls.length = 0;
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "New unanswered screenshot " + "detail ".repeat(400),
        attachments: [{ type: "image", id: "img_new", mediaType: "image/png", data: tinyPngBase64, sizeBytes: 68 }]
      }
    });
    await makeController().beforeModelCallHook(thread.id, { wakeId: "w2", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["acp", "cindy-vision"]);
  });

  test("pure native route preserves warm stepPrompt cache, uses fast cold fallback when warm primary fails, and avoids duplicate attempts", async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "work ".repeat(400) } });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "done",
        writtenBy: { provider: "anthropic", model: "claude-sonnet" }
      }
    });

    const calls: string[] = [];
    let failWarm = false;
    let failFast = false;
    const stepPrompt = makeStepPrompt([
      {
        providerName: "anthropic",
        model: "claude-sonnet",
        store,
        handler: () => {
          calls.push("warm-claude");
          if (failWarm) throw new Error("invalid request: warm failed");
          return "warm summary";
        }
      },
      {
        providerName: "cindy",
        model: "gemini-4-neon",
        store,
        handler: () => {
          calls.push("cold-cindy");
          return "cindy summary";
        }
      }
    ]);
    const fastCandidate = makeCandidate(store, {
      providerName: "llm-proxy",
      model: "deepseek-flash",
      handler: () => {
        calls.push("fast-deepseek");
        if (failFast) throw new Error("context length exceeded");
        return "fast summary";
      }
    });
    const fallbackRoute = makeCandidate(store, {
      providerName: "cindy",
      model: "gemini-4-neon",
      handler: () => { calls.push("route-cindy"); return "route cindy"; }
    });

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...fallbackRoute, candidates: [fallbackRoute] }),
      fastColdCompactionCandidates: () => [fastCandidate],
      stepPromptForThread: () => stepPrompt,
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} }
    });

    // 1. Warm primary succeeds -> fast never called, cache hit preserved.
    await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["warm-claude"]);

    // 2. Warm primary fails -> fast cold candidate runs BEFORE expensive cold cindy fallback.
    calls.length = 0;
    failWarm = true;
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "more ".repeat(400) } });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "done again",
        writtenBy: { provider: "anthropic", model: "claude-sonnet" }
      }
    });
    await controller.beforeModelCallHook(thread.id, { wakeId: "w2", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["warm-claude", "fast-deepseek"]);

    // 3. Warm primary fails AND fast rejects context length -> falls back cleanly to cold cindy (summarizeAlone, no stepPrompt).
    calls.length = 0;
    failFast = true;
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "even more ".repeat(400) } });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "done third",
        writtenBy: { provider: "anthropic", model: "claude-sonnet" }
      }
    });
    await controller.beforeModelCallHook(thread.id, { wakeId: "w3", reason: "user", triggerMessageId: null });
    expect(calls).toEqual(["warm-claude", "fast-deepseek", "cold-cindy"]);
    const rows = llmCallDetails(store);
    const cindyRow = rows.find((r) => r.model === "gemini-4-neon");
    expect(cindyRow?.metadata?.stepPrompt).toBeUndefined();
  });

  test("pure native sole paused warm candidate is retried if fast cold candidate fails", async () => {
    const { store, agentStore } = fresh();
    let now = 1_000_000;
    const pauses = new ModelPauses({ now: () => now });
    // Pause the sole warm route candidate via consecutive provider outages.
    for (let i = 0; i < 3; i++) {
      const check = pauses.begin("anthropic/claude-sonnet");
      pauses.end("anthropic/claude-sonnet", check, { error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) });
    }
    expect(pauses.blockedUntil("anthropic/claude-sonnet")).not.toBeNull();

    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "work ".repeat(400) } });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "done",
        writtenBy: { provider: "anthropic", model: "claude-sonnet" }
      }
    });

    const calls: string[] = [];
    const stepPrompt = makeStepPrompt([
      {
        providerName: "anthropic",
        model: "claude-sonnet",
        store,
        handler: () => {
          calls.push("warm-claude");
          return "warm recovered";
        }
      }
    ]);
    const fastCandidate = makeCandidate(store, {
      providerName: "llm-proxy",
      model: "deepseek-flash",
      handler: () => {
        calls.push("fast-deepseek");
        throw new Error("context length exceeded");
      }
    });
    const soleRoute = makeCandidate(store, {
      providerName: "anthropic",
      model: "claude-sonnet",
      handler: () => { calls.push("route-claude"); return "route claude"; }
    });

    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      modelPauses: pauses,
      store,
      agentStore,
      sse: noopSse,
      compressionForThread: () => ({ ...soleRoute, candidates: [soleRoute] }),
      fastColdCompactionCandidates: () => [fastCandidate],
      stepPromptForThread: () => stepPrompt,
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} }
    });

    const result = await controller.beforeModelCallHook(thread.id, { wakeId: "w1", reason: "user", triggerMessageId: null });
    expect(result.historyChanged).toBe(true);
    // Warm was initially pause-skipped in favor of unpaused fast, then retried once fast rejected input.
    expect(calls).toEqual(["fast-deepseek", "warm-claude"]);
  });

  test("idle compaction never invokes fast candidates", async () => {
    const { store, agentStore } = fresh();
    const thread = agentStore.getOrCreateThread("personal", "main");
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "idle ".repeat(400) } });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: { type: "assistant", text: "done" }
    });

    const calls: string[] = [];
    const stepPrompt = makeStepPrompt([
      {
        providerName: "anthropic",
        model: "claude-sonnet",
        store,
        handler: () => {
          calls.push("idle-warm");
          throw new Error("bad request");
        }
      }
    ]);
    const fastCandidate = makeCandidate(store, {
      providerName: "llm-proxy",
      model: "deepseek-flash",
      handler: () => {
        calls.push("fast");
        return "should never run";
      }
    });
    const route = makeCandidate(store, {
      providerName: "anthropic",
      model: "claude-sonnet",
      handler: () => { calls.push("route"); return "route"; }
    });

    let released = false;
    const controller = createAgentCompressionController({
      config: configWithThreshold(50),
      store,
      agentStore,
      sse: noopSse,
      holdThread: () => () => { released = true; },
      compressionForThread: () => ({ ...route, candidates: [route] }),
      fastColdCompactionCandidates: () => [fastCandidate],
      stepPromptForThread: () => stepPrompt,
      buildSystemPrompt: () => "system",
      extractWindow() {},
      cursors: { resetThread() {} }
    });

    const outcome = controller.compactIdle(thread.id, {
      minTokens: 10,
      idleMinutes: 15,
      only: () => true
    });
    expect(outcome).toBe("started");
    while (!released) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(calls).toEqual(["idle-warm"]);
  });
});
