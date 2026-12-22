import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_COMPRESSION_THRESHOLD_TOKENS,
  effectiveCompressionThresholdTokens
} from "../src/shared/settings.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { modelContextWindowTokens, normalizeModelsConfig } from "../src/server/config/model-resolution.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { createAgentCompressionController } from "../src/server/runtime/agent-compression-controller.js";
import { resolveActiveNativeModelRef } from "../src/server/runtime/agent-compression-planning.js";
import { createThreadModels } from "../src/server/runtime/thread-models.js";
import type { Config, ResolvedProviderConfig } from "../src/server/config/types.js";
import type { WakeTurnCandidate } from "../src/server/modules/agent/wake-loop.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { stub } from "./helpers/typed.js";

let env: StoresEnv | null = null;
afterEach(() => {
  env?.cleanup();
  env = null;
});

function nativeCandidate(providerName: string, model: string, supportsImageInput = true): WakeTurnCandidate {
  return {
    kind: "native",
    candidate: stub<WakeLlmCandidate>({
      meta: {
        providerName,
        provider: providerName,
        providerType: "openai",
        model,
        reasoningEffort: "provider-default"
      },
      supportsImageInput,
      supportsToolResultImages: supportsImageInput
    })
  };
}

function acpCandidate(providerName: string, model: string): WakeTurnCandidate {
  return {
    kind: "acp",
    target: stub<ResolvedProviderConfig>({
      providerName,
      provider: "acp",
      providerType: "acp",
      model,
      modelRef: `${providerName}/${model}`,
      acp: { preset: "codex", command: "codex", args: [] }
    }),
    supportsImageInput: true
  };
}

describe("native per-model context windows", () => {
  test("DEFAULT_COMPRESSION_THRESHOLD_TOKENS is 450,000 and effectiveCompressionThresholdTokens caps by 90% of window", () => {
    expect(DEFAULT_COMPRESSION_THRESHOLD_TOKENS).toBe(450_000);
    expect(effectiveCompressionThresholdTokens(450_000, undefined)).toBe(450_000);
    expect(effectiveCompressionThresholdTokens(450_000, null)).toBe(450_000);
    expect(effectiveCompressionThresholdTokens(450_000, 128_000)).toBe(115_200);
    expect(effectiveCompressionThresholdTokens(450_000, 200_000)).toBe(180_000);
    expect(effectiveCompressionThresholdTokens(450_000, 1_000_000)).toBe(450_000);
    expect(effectiveCompressionThresholdTokens(1_000_000, 1_000_000)).toBe(900_000);
  });

  test("normalizeModelsConfig preserves valid native chat contextWindowTokens and drops ACP or non-chat values", () => {
    const cfg = stub<Config>({
      models: {
        default: { model: "openai/small", reasoningEffort: "provider-default", modelFallbacks: [] },
        prices: { autoUpdate: false },
        providers: {
          openai: {
            type: "openai",
            baseURL: "https://api.openai.com/v1",
            apiKey: "k",
            models: [
              { id: "small", input: ["text", "image"], contextWindowTokens: 128_000 },
              { id: "invalid", input: ["text"], contextWindowTokens: 5000 },
              { id: "embed", input: ["text"], kind: "embedding", contextWindowTokens: 128_000 }
            ]
          },
          acp: {
            type: "acp",
            baseURL: "",
            apiKey: "",
            acp: { preset: "codex", command: "codex", args: [] },
            models: [{ id: "gpt-5", input: ["text"], contextWindowTokens: 200_000 }]
          }
        }
      }
    });
    normalizeModelsConfig(cfg);
    expect(modelContextWindowTokens(cfg, "openai/small")).toBe(128_000);
    expect(modelContextWindowTokens(cfg, "openai/invalid")).toBeUndefined();
    expect(modelContextWindowTokens(cfg, "openai/embed")).toBeUndefined();
    expect(modelContextWindowTokens(cfg, "acp/gpt-5")).toBeUndefined();
  });

  test("resolveActiveNativeModelRef honors ACP lead, model pauses, and nativeOnly fallback selection", () => {
    const mixed = [acpCandidate("acp", "gpt-5"), nativeCandidate("openai", "small"), nativeCandidate("openai", "big")];
    // Leading ACP candidate means no native model governs the normal turn budget.
    expect(resolveActiveNativeModelRef({ turnCandidates: mixed })).toBeNull();
    // During an ACP -> native fallback replay, nativeOnly skips ACP and picks the first unblocked native model.
    expect(resolveActiveNativeModelRef({ turnCandidates: mixed, nativeOnly: true })).toBe("openai/small");
    expect(
      resolveActiveNativeModelRef({
        turnCandidates: mixed,
        nativeOnly: true,
        isBlocked: (ref) => ref === "openai/small"
      })
    ).toBe("openai/big");
    // When ACP is paused, the unblocked native candidate becomes active.
    expect(
      resolveActiveNativeModelRef({
        turnCandidates: mixed,
        isBlocked: (ref) => ref === "acp/gpt-5"
      })
    ).toBe("openai/small");
  });

  test("compression controller uses nativeContextWindowForThread for budget, beforeModelCallHook, and native fallback replay", async () => {
    env = freshStoresEnv("md-native-ctx-");
    const thread = env.agentStore.getOrCreateThread("manager", "native-win-1");
    for (let i = 0; i < 6; i += 1) {
      env.agentStore.appendMessage({
        threadId: thread.id,
        role: i % 2 === 0 ? "user" : "assistant",
        source: i % 2 === 0 ? "user" : "self",
        content: i % 2 === 0
          ? { type: "text", text: `message ${i}: ${"x".repeat(12000)}` }
          : { type: "assistant", text: `reply ${i}: ${"y".repeat(12000)}` }
      });
    }
    const events: Array<{ event: string; data: unknown }> = [];
    let activeNativeWindow: number | null = 12_000; // 90% = 10,800
    let fallbackNativeWindow: number | null = 12_000;
    const mock = createMockLLM([{ text: "Compacted summary." }]);

    const controller = createAgentCompressionController({
      config: stub<Config>({ agent: stub<Config["agent"]>({ compressionThresholdTokens: 450_000 }) }),
      store: env.store,
      agentStore: env.agentStore,
      sse: {
        emit(event, data) {
          events.push({ event, data });
        }
      } as never,
      compressionForThread: () => ({
        model: mock,
        provider: "openai",
        supportsReasoning: false,
        recorder: new AgentLlmCallRecorder({
          store: env!.store,
          provider: "openai",
          providerType: "openai",
          providerName: "openai",
          model: "small",
          baseURL: "",
          apiMode: "responses"
        })
      }),
      buildSystemPrompt: () => "system",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      nativeContextWindowForThread: (_threadId, opts) =>
        opts?.nativeOnly ? fallbackNativeWindow : activeNativeWindow,
      onCompacted: () => {
        // Simulate clearing a sticky fallback back to a model with no window override.
        activeNativeWindow = null;
      }
    });

    // Small native window caps thread budget to 90% (10,800 vs global 450,000).
    expect(controller.contextBudgetTokensForThread(thread.id)).toBe(10_800);

    // compactBeforeFullReplay(targetKind: "native") uses nativeOnly fallback window even when active is null.
    activeNativeWindow = null;
    expect(controller.contextBudgetTokensForThread(thread.id)).toBe(450_000);
    fallbackNativeWindow = 12_000;
    const compacted = await controller.compactBeforeFullReplay(thread.id, "wake-1", { targetKind: "native" });
    expect(compacted).toBe(true);
    expect(mock.calls).toHaveLength(1);

    // agentCompressionFinished reports the post-compaction budget (450,000 after sticky reset).
    const finished = events.find((e) => e.event === SSE_EVENTS.agentCompressionFinished)?.data as {
      contextUsage?: { budgetTokens: number };
    };
    expect(finished?.contextUsage?.budgetTokens).toBe(450_000);
  });

  test("switching a thread model emits agentContextUsageUpdated with the new model's compaction budget", () => {
    env = freshStoresEnv("md-native-switch-");
    const storeEnv = env;
    const thread = storeEnv.agentStore.getOrCreateThread("manager", "switch-budget-1");
    const cfg = stub<Config>({
      models: {
        default: { model: "openai/big", reasoningEffort: "provider-default", modelFallbacks: [] },
        prices: { autoUpdate: false },
        providers: {
          openai: {
            type: "openai",
            baseURL: "https://api.openai.com/v1",
            apiKey: "k",
            models: [
              { id: "big", input: ["text", "image"] },
              { id: "small", input: ["text", "image"], contextWindowTokens: 128_000 }
            ]
          }
        }
      },
      agent: stub<Config["agent"]>({ compressionThresholdTokens: 450_000 })
    });
    const emitted: Array<{ event: string; data: unknown }> = [];
    const threadModels = createThreadModels({
      config: () => cfg,
      agentStore: storeEnv.agentStore,
      router: {
        routeModelRefFor: () => "openai/big",
        pickFor: (id) => storeEnv.agentStore.threadModelOverride(id),
        firstModelFor: (id, pick) => {
          const ref = pick !== undefined ? (pick ?? "openai/big") : (storeEnv.agentStore.threadModelOverride(id) ?? "openai/big");
          return { ref, routeReasoningEffort: "provider-default", routeServiceTier: "", serviceTiers: [""] };
        }
      },
      sse: {
        emit(event, data) {
          emitted.push({ event, data });
        }
      },
      contextUsageForThread: (id) => {
        const ref = storeEnv.agentStore.threadModelOverride(id) ?? "openai/big";
        const win = modelContextWindowTokens(cfg, ref) ?? null;
        return storeEnv.agentStore.getContextUsage(id, effectiveCompressionThresholdTokens(450_000, win));
      }
    });

    const result = threadModels.set(thread.id, "openai/small");
    expect(result.ok).toBe(true);
    const usageEvent = emitted.find((e) => e.event === SSE_EVENTS.agentContextUsageUpdated)?.data as {
      threadId: string;
      contextUsage: { budgetTokens: number };
    };
    expect(usageEvent?.threadId).toBe(thread.id);
    expect(usageEvent?.contextUsage.budgetTokens).toBe(115_200);
  });

  test("native-to-native failover rechecks the fallback model's context window and rebuilds the prompt after compaction", async () => {
    env = freshStoresEnv("md-native-failover-ctx-");
    const storeEnv = env;
    const thread = storeEnv.agentStore.getOrCreateThread("manager", "failover-ctx-1");
    for (let i = 0; i < 6; i += 1) {
      storeEnv.agentStore.appendMessage({
        threadId: thread.id,
        role: i % 2 === 0 ? "user" : "assistant",
        source: i % 2 === 0 ? "user" : "self",
        content: i % 2 === 0
          ? { type: "text", text: `turn ${i}: ${"x".repeat(12000)}` }
          : { type: "assistant", text: `reply ${i}: ${"y".repeat(12000)}` }
      });
    }
    // Add the new user prompt that triggers the wake.
    storeEnv.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Please continue." }
    });

    const primaryErr = Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
    const primaryMock = createMockLLM([{ error: primaryErr }, { error: primaryErr }, { error: primaryErr }]);
    const fallbackMock = createMockLLM([{ text: "Handled on smaller fallback after compaction." }]);
    const summaryMock = createMockLLM([{ text: "Compacted earlier turns for smaller window." }]);

    const windowsByRef: Record<string, number | undefined> = {
      "openai/big": undefined,
      "openai/small": 12_000 // 90% = 10,800
    };
    const primaryCandidate: WakeTurnCandidate = {
      kind: "native",
      candidate: stub<WakeLlmCandidate>({
        model: primaryMock,
        meta: {
          provider: "openai",
          providerType: "openai",
          providerName: "openai",
          model: "big",
          reasoningEffort: "provider-default"
        },
        supportsImageInput: true,
        supportsToolResultImages: true
      })
    };
    const fallbackCandidate: WakeTurnCandidate = {
      kind: "native",
      candidate: stub<WakeLlmCandidate>({
        model: fallbackMock,
        meta: {
          provider: "openai",
          providerType: "openai",
          providerName: "openai",
          model: "small",
          reasoningEffort: "provider-default"
        },
        supportsImageInput: true,
        supportsToolResultImages: true
      })
    };

    const controller = createAgentCompressionController({
      config: stub<Config>({ agent: stub<Config["agent"]>({ compressionThresholdTokens: 450_000 }) }),
      store: storeEnv.store,
      agentStore: storeEnv.agentStore,
      sse: { emit() {} } as never,
      compressionForThread: () => ({
        model: summaryMock,
        provider: "openai",
        supportsReasoning: false,
        recorder: new AgentLlmCallRecorder({
          store: storeEnv.store,
          provider: "openai",
          providerType: "openai",
          providerName: "openai",
          model: "summarizer",
          baseURL: "",
          apiMode: "responses"
        })
      }),
      buildSystemPrompt: () => "system",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      nativeContextWindowForThread: (_threadId, opts) => {
        const ref = opts?.modelRef ?? "openai/big";
        return windowsByRef[ref] ?? null;
      }
    });

    const scheduler = createTestWakeScheduler({
      agentStore: storeEnv.agentStore,
      llmModel: primaryMock,
      turnCandidatesForThread: () => [primaryCandidate, fallbackCandidate],
      beforeModelCallHook: (tid, info) => controller.beforeModelCallHook(tid, info),
      onBeforeFullReplay: (tid, wakeId, opts) => controller.compactBeforeFullReplay(tid, wakeId, opts)
    });

    const wakeId = await scheduler.wakeAndWait(thread.id, "user", null);

    expect(wakeId).toBeTruthy();
    // Primary was attempted with the uncompacted history (18K < 450K).
    expect(primaryMock.streamCalls.length).toBeGreaterThan(0);
    const primaryMsgCount = primaryMock.streamCalls[0]!.prompt.length;
    // Before trying openai/small (10,800 threshold), compaction ran once.
    expect(summaryMock.calls).toHaveLength(1);
    // Fallback received the newly compacted, shorter prompt containing the summary.
    expect(fallbackMock.streamCalls).toHaveLength(1);
    const fallbackPrompt = fallbackMock.streamCalls[0]!.prompt;
    expect(fallbackPrompt.length).toBeLessThan(primaryMsgCount);
    expect(JSON.stringify(fallbackPrompt)).toContain("Compacted earlier turns for smaller window.");
  });

  test("failed fallback compaction preparation is retried before calling the fallback model", async () => {
    env = freshStoresEnv("md-native-failover-prep-retry-");
    const storeEnv = env;
    const thread = storeEnv.agentStore.getOrCreateThread("manager", "failover-prep-retry-1");
    for (let i = 0; i < 6; i += 1) {
      storeEnv.agentStore.appendMessage({
        threadId: thread.id,
        role: i % 2 === 0 ? "user" : "assistant",
        source: i % 2 === 0 ? "user" : "self",
        content: i % 2 === 0
          ? { type: "text", text: `turn ${i}: ${"x".repeat(12000)}` }
          : { type: "assistant", text: `reply ${i}: ${"y".repeat(12000)}` }
      });
    }
    storeEnv.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Continue after transient compaction failure." }
    });

    const primaryErr = Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
    const primaryMock = createMockLLM([{ error: primaryErr }, { error: primaryErr }, { error: primaryErr }]);
    const fallbackMock = createMockLLM([{ text: "Succeeded after retried compaction." }]);
    const summaryMock = createMockLLM([{ text: "Compacted on second preparation try." }]);

    const primaryCandidate: WakeTurnCandidate = {
      kind: "native",
      candidate: stub<WakeLlmCandidate>({
        model: primaryMock,
        meta: { provider: "openai", providerType: "openai", providerName: "openai", model: "big", reasoningEffort: "provider-default" },
        supportsImageInput: true,
        supportsToolResultImages: true
      })
    };
    const fallbackCandidate: WakeTurnCandidate = {
      kind: "native",
      candidate: stub<WakeLlmCandidate>({
        model: fallbackMock,
        meta: { provider: "openai", providerType: "openai", providerName: "openai", model: "small", reasoningEffort: "provider-default" },
        supportsImageInput: true,
        supportsToolResultImages: true
      })
    };

    const controller = createAgentCompressionController({
      config: stub<Config>({ agent: stub<Config["agent"]>({ compressionThresholdTokens: 450_000 }) }),
      store: storeEnv.store,
      agentStore: storeEnv.agentStore,
      sse: { emit() {} } as never,
      compressionForThread: () => ({
        model: summaryMock,
        provider: "openai",
        supportsReasoning: false,
        recorder: new AgentLlmCallRecorder({
          store: storeEnv.store,
          provider: "openai",
          providerType: "openai",
          providerName: "openai",
          model: "summarizer",
          baseURL: "",
          apiMode: "responses"
        })
      }),
      buildSystemPrompt: () => "system",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      nativeContextWindowForThread: (_threadId, opts) => (opts?.modelRef === "openai/small" ? 12_000 : null)
    });

    let replayCalls = 0;
    const scheduler = createTestWakeScheduler({
      agentStore: storeEnv.agentStore,
      llmModel: primaryMock,
      turnCandidatesForThread: () => [primaryCandidate, fallbackCandidate],
      beforeModelCallHook: (tid, info) => controller.beforeModelCallHook(tid, info),
      onBeforeFullReplay: async (tid, wakeId, opts) => {
        replayCalls += 1;
        if (replayCalls === 1) {
          throw Object.assign(new Error("Compaction upstream 503"), { statusCode: 503 });
        }
        return controller.compactBeforeFullReplay(tid, wakeId, opts);
      }
    });

    await scheduler.wakeAndWait(thread.id, "user", null);

    expect(replayCalls).toBe(2);
    expect(summaryMock.calls).toHaveLength(1);
    expect(fallbackMock.streamCalls).toHaveLength(1);
    expect(JSON.stringify(fallbackMock.streamCalls[0]!.prompt)).toContain("Compacted on second preparation try.");
  });
});
