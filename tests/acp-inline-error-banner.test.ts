import { afterEach, describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import {
  createAcpErrorStopReasonError,
  detectAcpInlineErrorBanner
} from "../src/server/modules/acp/acp-turn-helpers.js";
import { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { AcpSessionStore } from "../src/server/modules/acp/acp-session-store.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import {
  AcpClientManager,
  normalizeAcpError,
  type ManagedAcpProcess
} from "../src/server/modules/acp/acp-client-manager.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import { countsAgainstModel, isQuotaLlmError } from "../src/server/modules/llm/retry-policy.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import { stub } from "./helpers/typed.js";

function makeAgyTarget(model = "gemini-4-neon"): ResolvedProviderConfig {
  return {
    provider: "acp",
    providerType: "acp",
    providerName: "agy",
    model,
    modelRef: `agy/${model}`,
    baseURL: "",
    apiKey: "",
    organizationId: "",
    reasoningEffort: "provider-default",
    supportsReasoning: true,
    serviceTier: "",
    acp: { preset: "agy", command: "agy", args: ["acp"] }
  };
}

function makeFakeAcpClient(streamedChunks: string[], preset: "agy" | "droid" = "agy") {
  const listeners = new Map<string, Set<(update: acp.SessionUpdate) => void>>();
  let seq = 0;
  let promptCalls = 0;
  const managed = {
    config: { preset, command: preset, args: ["acp"] },
    initResult: {
      protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { image: true } }
    },
    closed: false
  } as unknown as ManagedAcpProcess;

  const clientManager = stub<AcpClientManager>({
    ensureProcess: async () => managed,
    beginTurn: () => {},
    endTurn: () => {},
    createSession: async () => ({
      sessionId: `sess_${++seq}`,
      currentModelId: "gemini-4-neon",
      availableModelIds: ["gemini-4-neon"],
      configOptions: [],
      systemPromptApplied: true,
      supportsImages: true
    }),
    loadSession: async () => null,
    applyModelAndEffort: async (_proc, _meta, modelId) => ({
      modelId,
      thoughtLevel: null
    }),
    needsSessionResetForModelOrEffort: async () => false,
    releaseSession: () => {},
    cancel: async () => {},
    terminateProcess: () => {},
    terminateThread: () => {},
    subscribeSession: (_proc, sessionId, cb) => {
      if (!listeners.has(sessionId)) listeners.set(sessionId, new Set());
      listeners.get(sessionId)!.add(cb);
      return () => {
        listeners.get(sessionId)?.delete(cb);
      };
    },
    subscribePermissionRejection: () => () => {},
    prompt: async (_proc, sessionId) => {
      promptCalls += 1;
      const cbs = listeners.get(sessionId);
      if (cbs) {
        for (const text of streamedChunks) {
          for (const cb of cbs) {
            cb({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text }
            } as acp.SessionUpdate);
          }
        }
      }
      return { stopReason: "end_turn" as const };
    }
  });

  return { clientManager, managed, getPromptCalls: () => promptCalls };
}

describe("detectAcpInlineErrorBanner", () => {
  test("detects real agy inline quota, capacity, and gRPC error banners", () => {
    const quota = detectAcpInlineErrorBanner(
      "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26m26s.\n",
      "agy"
    );
    expect(quota).not.toBeNull();
    expect(quota!.message).toBe(
      "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26m26s."
    );
    expect(quota!.status).toBe(429);
    expect(isQuotaLlmError(quota)).toBe(true);
    expect(countsAgainstModel(quota)).toBe(true);

    const capacity = detectAcpInlineErrorBanner(
      "\n⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-high on the server)\n",
      "agy"
    );
    expect(capacity?.status).toBe(503);
    expect(countsAgainstModel(capacity)).toBe(true);

    const notFound = detectAcpInlineErrorBanner(
      "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\nError ID: 86378077-3096-4dec-8ec9-797bf9e887e7-73\n",
      "agy"
    );
    expect(notFound?.status).toBe(404);
    expect(notFound?.message).toContain("Error ID: 86378077-3096-4dec-8ec9-797bf9e887e7-73");

    const geoBlocked = detectAcpInlineErrorBanner(
      "\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n",
      "agy"
    );
    expect(geoBlocked?.status).toBe(400);

    // Partial real output followed by a trailing runtime quota banner still triggers failure.
    const partialThenQuota = detectAcpInlineErrorBanner(
      "Checking the logs now...\n\n⚠ Individual quota reached. Resets in 15m0s.\n",
      "agy"
    );
    expect(partialThenQuota?.status).toBe(429);

    expect(
      detectAcpInlineErrorBanner("\n⚠ Rate limit exceeded. Please try again in 5m.\n", "agy")?.status
    ).toBe(429);
    expect(
      detectAcpInlineErrorBanner("\n⚠ Error: You have exceeded your quota.\n", "agy")?.status
    ).toBe(429);
    expect(
      detectAcpInlineErrorBanner("\n⚠ Usage limit reached. Resets in 1h.\n", "agy")?.status
    ).toBe(429);
    expect(
      detectAcpInlineErrorBanner("\n⚠ Quota resets in 10m.\n", "agy")?.status
    ).toBe(429);
    expect(
      detectAcpInlineErrorBanner("\n⚠ Too many requests. Please try again shortly.\n", "agy")?.status
    ).toBe(429);
    expect(
      detectAcpInlineErrorBanner(
        "~~~text\nhello\n~~~\n\n⚠ Individual quota reached. Resets in 26m26s.\n",
        "agy"
      )?.status
    ).toBe(429);
  });
});

describe("ACP inline quota banner failover integration", () => {
  let env: StoresEnv | null = null;
  let mcpServer: MandateMcpServer | null = null;

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.dispose();
      mcpServer = null;
    }
    if (env) {
      env.cleanup();
      env = null;
    }
  });

  test("WakeLoop pauses agy and switches to fallback model instead of persisting the inline quota warning", async () => {
    env = freshStoresEnv();
    mcpServer = new MandateMcpServer();
    const thread = env.agentStore.getOrCreateThread("personal", null);
    env.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Check status" },
      wakeId: null
    });

    const sseEvents: Array<{ event: string; data: unknown }> = [];
    const sse = {
      emit: (event: string, data: unknown) => {
        sseEvents.push({ event, data });
      }
    };
    const { clientManager, getPromptCalls } = makeFakeAcpClient([
      "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26m26s.\n"
    ]);
    const sessionStore = new AcpSessionStore(env.store.db);
    const agyTarget = makeAgyTarget("gemini-4-neon");
    const runner = new AcpTurnRunner({
      agentStore: env.agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse,
      buildSystemPrompt: () => "System prompt",
      buildToolScope: MANAGER_SCOPE,
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => new ToolDispatcher(new ToolRegistry()),
      createCallRecorder: (target) =>
        new AgentLlmCallRecorder({
          store: env!.store,
          provider: "acp",
          providerId: target.providerName,
          providerName: target.providerName,
          model: target.model,
          baseURL: "",
          apiMode: "acp"
        })
    });

    const fallbackLlm = createMockLLM([{ text: "Recovered cleanly on backup model." }], { mode: "stream" });
    const fallbackRecorder = new AgentLlmCallRecorder({
      store: env.store,
      provider: "openai",
      providerId: "backup",
      providerName: "backup",
      model: "backup-model",
      baseURL: "https://example.invalid/v1",
      apiMode: "streamText"
    });
    const pauses = new ModelPauses();
    const judgeInputs: Array<{ errorMessage: string; modelRef: string }> = [];
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: fallbackLlm,
      sse,
      acpRunner: runner,
      modelPauses: pauses,
      judgeAcpFallback: async (input) => {
        judgeInputs.push({ errorMessage: input.errorMessage, modelRef: input.modelRef });
        return {
          category: "quota_or_long",
          action: "fallback",
          resetAfterSeconds: 26 * 60 + 26,
          shortReason: "individual quota reached"
        };
      },
      turnCandidatesForThread: () => [
        { kind: "acp", target: agyTarget },
        {
          kind: "native",
          candidate: {
            model: fallbackLlm,
            provider: "backup",
            modelId: "backup-model",
            modelRef: "backup/backup-model",
            reasoningEffort: "provider-default",
            recorder: fallbackRecorder
          }
        }
      ]
    });

    const wakeId = await wakeAndWait(thread.id, "user", null);

    const completedWake = env.agentStore.getWakeById(wakeId);
    expect(completedWake?.status).toBe("finished");
    expect(getPromptCalls()).toBe(1);
    expect(judgeInputs).toHaveLength(1);
    expect(judgeInputs[0]!.modelRef).toBe("agy/gemini-4-neon");
    expect(judgeInputs[0]!.errorMessage).toContain("Individual quota reached");
    expect(judgeInputs[0]!.errorMessage).toContain("Resets in 26m26s");

    // The quota warning banner must NEVER be persisted as an assistant reply.
    const assistantTexts = env.agentStore
      .getActiveMessages(thread.id)
      .filter((m) => m.role === "assistant" && m.content.type === "assistant")
      .map((m) => (m.content.type === "assistant" ? m.content.text ?? "" : ""));
    expect(assistantTexts.some((t) => t.includes("Individual quota reached"))).toBe(false);
    expect(assistantTexts.some((t) => t.includes("Recovered cleanly on backup model."))).toBe(true);

    // Transient streamed quota delta was cleared before fallback output.
    expect(
      sseEvents.some(
        (e) =>
          e.event === SSE_EVENTS.agentMessageDelta &&
          (e.data as { totalText?: string }).totalText === ""
      )
    ).toBe(true);

    // agy model was paused as a quota pause (eligible for early quota-probe unlock).
    const pauseSnap = pauses.snapshot().find((entry) => entry.ref === "agy/gemini-4-neon");
    expect(pauseSnap?.status).toBe("paused");
    expect(pauseSnap?.kind).toBe("quota");

    // Activity llm_calls recorded agy's call as failed, not succeeded.
    const agyCall = env.store.db
      .query("SELECT status, error_json FROM llm_calls WHERE provider_name = 'agy' ORDER BY created_at DESC LIMIT 1")
      .get() as { status: string; error_json: string | null } | null;
    expect(agyCall?.status).toBe("failed");
    expect(agyCall?.error_json).toContain("Individual quota reached");
  });

  test("ACP v2 stopReason 'error' on main chat turns clears transient text and triggers fallback", async () => {
    expect(createAcpErrorStopReasonError({ stopReason: "end_turn" }, "ACP turn")).toBeNull();
    const fallbackMsgErr = createAcpErrorStopReasonError({ stopReason: "error" }, "ACP turn");
    expect(fallbackMsgErr?.message).toBe("ACP turn stopped with error");
    expect(fallbackMsgErr?.acpStopReason).toBe("error");

    const structuredErr = createAcpErrorStopReasonError(
      { stopReason: "error", error: { message: "Provider overloaded", status: 503, code: "UNAVAILABLE" } },
      "ACP turn"
    );
    expect(structuredErr?.message).toBe("Provider overloaded");
    expect(structuredErr?.status).toBe(503);
    expect(structuredErr?.code).toBe("UNAVAILABLE");

    // Preserve nested JSON-RPC `error.data` through AcpClientManager.prompt -> normalizeAcpError.
    const realManager = new AcpClientManager();
    const parsedPrompt = await realManager.prompt(
      {
        config: { preset: "custom", command: "custom-acp", args: ["acp"] },
        connection: {
          agent: {
            request: async () => ({
              stopReason: "error",
              error: {
                code: -32603,
                message: "Internal error",
                data: { status: 429, message: "Quota exhausted" }
              }
            })
          }
        }
      } as unknown as ManagedAcpProcess,
      "v2_data_sess",
      []
    );
    const normalizedDataErr = normalizeAcpError(
      createAcpErrorStopReasonError(parsedPrompt, "ACP turn")
    ) as Error & { status?: number };
    expect(normalizedDataErr.status).toBe(429);
    expect(normalizedDataErr.message).toContain("Quota exhausted");
    expect(isQuotaLlmError(normalizedDataErr)).toBe(true);
    expect(countsAgainstModel(normalizedDataErr)).toBe(true);

    env = freshStoresEnv();
    mcpServer = new MandateMcpServer();
    const thread = env.agentStore.getOrCreateThread("personal", null);
    env.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Ping" },
      wakeId: null
    });

    const sseEvents: Array<{ event: string; data: unknown }> = [];
    const sse = {
      emit: (event: string, data: unknown) => {
        sseEvents.push({ event, data });
      }
    };
    const listeners = new Map<string, Set<(update: acp.SessionUpdate) => void>>();
    const managed = {
      config: { preset: "custom", command: "custom-acp", args: ["acp"] },
      initResult: {
        protocolVersion: 2,
        agentCapabilities: { promptCapabilities: { image: true } }
      },
      closed: false
    } as unknown as ManagedAcpProcess;
    const clientManager = stub<AcpClientManager>({
      ensureProcess: async () => managed,
      beginTurn: () => {},
      endTurn: () => {},
      createSession: async () => ({
        sessionId: "v2_sess_1",
        currentModelId: "custom-pro",
        availableModelIds: ["custom-pro"],
        configOptions: [],
        systemPromptApplied: true
      }),
      loadSession: async () => null,
      applyModelAndEffort: async (_proc, _meta, modelId) => ({ modelId, thoughtLevel: null }),
      needsSessionResetForModelOrEffort: async () => false,
      releaseSession: () => {},
      cancel: async () => {},
      terminateProcess: () => {},
      terminateThread: () => {},
      subscribeSession: (_proc, sessionId, cb) => {
        if (!listeners.has(sessionId)) listeners.set(sessionId, new Set());
        listeners.get(sessionId)!.add(cb);
        return () => {
          listeners.get(sessionId)?.delete(cb);
        };
      },
      subscribePermissionRejection: () => () => {},
      prompt: async (_proc, sessionId) => {
        for (const cb of listeners.get(sessionId) ?? []) {
          cb({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Partial before v2 error" }
          } as acp.SessionUpdate);
        }
        return {
          stopReason: "error" as const,
          error: { message: "Upstream 503 overloaded", status: 503, code: "UNAVAILABLE" }
        };
      }
    });

    const customTarget: ResolvedProviderConfig = {
      provider: "acp",
      providerType: "acp",
      providerName: "customacp",
      model: "custom-pro",
      modelRef: "customacp/custom-pro",
      baseURL: "",
      apiKey: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      supportsReasoning: true,
      serviceTier: "",
      acp: { preset: "custom", command: "custom-acp", args: ["acp"] }
    };

    const runner = new AcpTurnRunner({
      agentStore: env.agentStore,
      sessionStore: new AcpSessionStore(env.store.db),
      clientManager,
      mcpServer,
      sse,
      buildSystemPrompt: () => "System prompt",
      buildToolScope: MANAGER_SCOPE,
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => new ToolDispatcher(new ToolRegistry()),
      createCallRecorder: (target) =>
        new AgentLlmCallRecorder({
          store: env!.store,
          provider: "acp",
          providerId: target.providerName,
          providerName: target.providerName,
          model: target.model,
          baseURL: "",
          apiMode: "acp"
        })
    });

    const fallbackLlm = createMockLLM([{ text: "Recovered after v2 error." }], { mode: "stream" });
    const fallbackRecorder = new AgentLlmCallRecorder({
      store: env.store,
      provider: "openai",
      providerId: "backup",
      providerName: "backup",
      model: "backup-model",
      baseURL: "https://example.invalid/v1",
      apiMode: "streamText"
    });
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: fallbackLlm,
      sse,
      acpRunner: runner,
      modelPauses: new ModelPauses(),
      judgeAcpFallback: async () => ({
        category: "transient",
        action: "fallback",
        resetAfterSeconds: null,
        shortReason: "upstream 503 overloaded"
      }),
      turnCandidatesForThread: () => [
        { kind: "acp", target: customTarget },
        {
          kind: "native",
          candidate: {
            model: fallbackLlm,
            provider: "backup",
            modelId: "backup-model",
            modelRef: "backup/backup-model",
            reasoningEffort: "provider-default",
            recorder: fallbackRecorder
          }
        }
      ]
    });

    const wakeId = await wakeAndWait(thread.id, "user", null);
    expect(env.agentStore.getWakeById(wakeId)?.status).toBe("finished");

    const replies = env.agentStore
      .getActiveMessages(thread.id)
      .filter((m) => m.role === "assistant" && m.content.type === "assistant")
      .map((m) => (m.content.type === "assistant" ? m.content.text ?? "" : ""));
    expect(replies).toEqual(["Recovered after v2 error."]);
    expect(
      sseEvents.some(
        (e) =>
          e.event === SSE_EVENTS.agentMessageDelta &&
          (e.data as { totalText?: string }).totalText === ""
      )
    ).toBe(true);

    const callRow = env.store.db
      .query("SELECT status, error_json FROM llm_calls WHERE provider_name = 'customacp' ORDER BY created_at DESC LIMIT 1")
      .get() as { status: string; error_json: string | null } | null;
    expect(callRow?.status).toBe("failed");
    expect(callRow?.error_json).toContain("Upstream 503 overloaded");
  });
});
