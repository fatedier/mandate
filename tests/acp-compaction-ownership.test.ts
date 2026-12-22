import { afterEach, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import { createAgentCompressionController } from "../src/server/runtime/agent-compression-controller.js";
import { createWindowExtractor } from "../src/server/runtime/agent-memory-hooks.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { resolveActiveAcpTarget } from "../src/server/runtime/agent-compression-planning.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { AcpSessionStore } from "../src/server/modules/acp/acp-session-store.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import type { AcpClientManager, ManagedAcpProcess } from "../src/server/modules/acp/acp-client-manager.js";
import { type ToolDispatcher, type WakeTurnCandidate } from "../src/server/modules/agent/wake-loop.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import type { Config } from "../src/server/config.js";
import { acpCompactionOf } from "../src/shared/acp-compaction.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { stub } from "./helpers/typed.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function configWithThreshold(compressionThresholdTokens: number) {
  return stub<Config>({ agent: stub<Config["agent"]>({ compressionThresholdTokens }) });
}

function acpTarget(): ResolvedProviderConfig {
  return {
    provider: "acp",
    providerType: "acp",
    providerName: "prv_acp",
    model: "model-250k",
    modelRef: "prv_acp/model-250k",
    baseURL: "",
    apiKey: "",
    organizationId: "",
    reasoningEffort: "provider-default",
    supportsReasoning: true,
    serviceTier: "",
    acp: {
      preset: "droid",
      command: "droid",
      args: ["exec", "--output-format", "acp"]
    }
  };
}

test("resolveActiveAcpTarget matches WakeScheduler image eligibility and blockedUntil dispatch order", () => {
  const nativePrimary: WakeTurnCandidate = {
    kind: "native",
    candidate: stub<WakeLlmCandidate>({
      meta: { provider: "openai", providerName: "prv_native", model: "gpt-primary" },
      supportsImageInput: true
    })
  };
  const fallbackTarget = acpTarget();
  const acpFallback: WakeTurnCandidate = { kind: "acp", target: fallbackTarget, supportsImageInput: false };
  const turnCandidates = [nativePrimary, acpFallback];

  // Unblocked native primary -> native governs (null).
  expect(resolveActiveAcpTarget({ turnCandidates })).toBeNull();

  // Primary blocked (paused or probe in flight) -> ACP fallback governs.
  expect(
    resolveActiveAcpTarget({
      turnCandidates,
      isBlocked: (ref) => ref === "prv_native/gpt-primary"
    })
  ).toBe(fallbackTarget);

  // Image-bearing thread with blocked vision-native primary and text-only ACP fallback ->
  // image eligibility filters out text-only ACP first, so native remains the sole eligible model.
  env = freshStoresEnv("md-acp-img-budget-");
  const imgThread = env.agentStore.getOrCreateThread("manager", null);
  env.agentStore.appendMessage({
    threadId: imgThread.id,
    role: "user",
    source: "user",
    content: {
      type: "text",
      text: "see image",
      attachments: [{ type: "image", id: "img1", name: "a.png", mediaType: "image/png", data: "AA==", sizeBytes: 2 }]
    }
  });
  expect(
    resolveActiveAcpTarget({
      turnCandidates,
      activeMessages: env.agentStore.getActiveMessages(imgThread.id),
      includeImages: true,
      includeToolResultImages: true,
      isBlocked: (ref) => ref === "prv_native/gpt-primary"
    })
  ).toBeNull();

  // ACP primary blocked -> next ACP fallback governs.
  const altTarget = { ...acpTarget(), model: "model-1m", modelRef: "prv_acp/model-1m" };
  expect(
    resolveActiveAcpTarget({
      turnCandidates: [{ kind: "acp", target: fallbackTarget }, { kind: "acp", target: altTarget }],
      isBlocked: (ref) => ref === fallbackTarget.modelRef
    })
  ).toBe(altTarget);
});

test("willReplayFullHistory treats idle-evicted loadSession-capable sessions as resumable and restores lastContextTokens across session/load", async () => {
  env = freshStoresEnv("md-acp-resume-replay-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const sessionStore = new AcpSessionStore(env.store.db);
  const mcpServer = new MandateMcpServer();
  const listeners = new Map<string, Set<(u: acp.SessionUpdate) => void>>();
  const emit = (sessionId: string, update: acp.SessionUpdate) => {
    for (const fn of listeners.get(sessionId) ?? []) fn(update);
  };

  const agyTarget: ResolvedProviderConfig = {
    provider: "acp",
    providerType: "acp",
    providerName: "prv_agy",
    model: "gemini-4-neon",
    modelRef: "prv_agy/gemini-4-neon",
    baseURL: "",
    apiKey: "",
    organizationId: "",
    reasoningEffort: "high",
    supportsReasoning: true,
    serviceTier: "",
    acp: {
      preset: "agy",
      command: "agy",
      args: ["acp"]
    }
  };

  let proc = {
    closed: false,
    config: agyTarget.acp!,
    initResult: { agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } }
  } as unknown as ManagedAcpProcess;
  let promptCalls = 0;
  let loadCalls = 0;

  const clientManager = stub<AcpClientManager>({
    ensureProcess: async () => proc,
    beginTurn: () => {},
    endTurn: () => {},
    createSession: async () => ({
      sessionId: "sess_agy_1",
      systemPromptApplied: true,
      currentModelId: "gemini-4-neon",
      availableModelIds: ["gemini-4-neon"],
      configOptions: [{ id: "thought_level", category: "thought_level", name: "Effort", currentValue: "high", defaultValue: "high", options: [{ value: "high", name: "High" }] }]
    }),
    loadSession: async (_m, input) => {
      loadCalls += 1;
      return {
        sessionId: input.sessionId,
        systemPromptApplied: true,
        currentModelId: "gemini-4-neon",
        availableModelIds: ["gemini-4-neon"],
        configOptions: [{ id: "thought_level", category: "thought_level", name: "Effort", currentValue: "high", defaultValue: "high", options: [{ value: "high", name: "High" }] }]
      };
    },
    applyModelAndEffort: async (_m, _meta, model, effort) => ({
      modelId: model,
      thoughtLevel: effort === "provider-default" ? "high" : effort
    }),
    subscribeSession: (_m, sessionId, fn) => {
      const set = listeners.get(sessionId) ?? new Set();
      set.add(fn);
      listeners.set(sessionId, set);
      return () => set.delete(fn);
    },
    subscribePermissionRejection: () => () => {},
    prompt: async (_m, sessionId) => {
      promptCalls += 1;
      if (promptCalls === 1) {
        emit(sessionId, { sessionUpdate: "usage_update", used: 485_000, size: 1_048_576 } as acp.SessionUpdate);
        emit(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before idle" } } as acp.SessionUpdate);
      } else {
        // First step after session/load drops from 485K -> 94K (internal CLI compaction).
        emit(sessionId, { sessionUpdate: "usage_update", used: 94_000, size: 1_048_576 } as acp.SessionUpdate);
        emit(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after reload" } } as acp.SessionUpdate);
      }
      return { stopReason: "end_turn" };
    }
  });

  const runner = new AcpTurnRunner({
    agentStore: env.agentStore,
    sessionStore,
    clientManager,
    mcpServer,
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    buildSystemPrompt: () => "sys",
    buildToolScope: () => ({ kind: "manager", managerDir: process.cwd(), projectWorkingDirs: [] }),
    toolDefinitionsForThread: () => [],
    toolDispatcherForThread: () => stub<ToolDispatcher>({ dispatch: async () => ({ result: "ok" }) }),
    createCallRecorder: (target) => new AgentLlmCallRecorder({
      store: env!.store,
      provider: "acp",
      providerId: target.providerName,
      providerName: target.providerName,
      providerType: "acp",
      model: target.model,
      baseURL: "",
      apiMode: "acp"
    })
  });

  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "turn 1" } });
  await runner.runTurn({ threadId: thread.id, wakeId: "w1", target: agyTarget, signal: new AbortController().signal });

  expect(sessionStore.get(thread.id)).toMatchObject({
    supportsLoadSession: true,
    lastContextTokens: 485_000
  });

  // Simulate 10m idle eviction: subprocess closed, but stored session is resumable via session/load.
  proc.closed = true;
  expect(runner.willReplayFullHistory(thread.id, agyTarget)).toBe(false);
  // Changing model or switching to a non-resumable preset still reports full replay.
  expect(runner.willReplayFullHistory(thread.id, { ...agyTarget, model: "gemini-4-hydrogen" })).toBe(true);
  expect(runner.willReplayFullHistory(thread.id, { ...agyTarget, acp: { preset: "codex", command: "codex", args: [] } })).toBe(true);

  // Fresh subprocess resumes via session/load, restores lastContextTokens=485K, and catches the 485K->94K drop.
  proc = {
    closed: false,
    config: agyTarget.acp!,
    initResult: { agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } }
  } as unknown as ManagedAcpProcess;
  const u2 = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "turn 2" } });
  const outcome2 = await runner.runTurn({ threadId: thread.id, wakeId: "w2", target: agyTarget, signal: new AbortController().signal });
  expect(loadCalls).toBe(1);
  expect(outcome2.acpCompaction).toEqual({
    tokensBefore: 485_000,
    tokensAfter: 94_000,
    extractedThroughSeq: u2.seq
  });
  expect(sessionStore.get(thread.id)?.lastContextTokens).toBe(94_000);
  await runner.dispose();
});

test("WakeScheduler appends acp-compaction notice and extracts memory prefix once without duplicating on later compaction or restart", async () => {
  env = freshStoresEnv("md-acp-compact-notice-");
  const thread = env.agentStore.getOrCreateThread("personal", null);
  const m1 = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "remember alpha" } });
  const m2 = env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "noted alpha" } });
  const m3 = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "continue" } });

  const extractedBatches: string[] = [];
  const makeExtractor = () => {
    const baseModel = createMockLLM([
      { text: JSON.stringify({ entries: [] }) },
      { text: JSON.stringify({ entries: [] }) }
    ]);
    const wrappedModel = {
      ...baseModel,
      doStream: async (opts: { prompt: unknown }) => {
        extractedBatches.push(JSON.stringify(opts.prompt));
        return baseModel.doStream(opts as never);
      }
    };
    return createWindowExtractor({
      agentStore: env!.agentStore,
      projectsStore: env!.projects,
      workersStore: env!.workers,
      memory: new MemoryManager(new LocalMemoryProvider(env!.store.db)),
      records: new WorkerRecordStore(env!.store.db),
      route: () => ({
        candidates: [{
          model: wrappedModel as never,
          provider: "openai",
          supportsReasoning: undefined,
          recorder: new AgentLlmCallRecorder({ store: env!.store, provider: "openai", model: "extractor", baseURL: "", apiMode: "streamText" })
        }],
        repeatCheck: []
      }),
      budgetTokens: () => 500_000,
      sse: stub<AgentSseEmitter>({ emit: () => {} })
    });
  };

  const extractor1 = makeExtractor();
  const emitted: Array<{ event: string; data: unknown }> = [];
  const agyTarget: ResolvedProviderConfig = {
    provider: "acp",
    providerType: "acp",
    providerName: "prv_agy",
    model: "gemini-4-neon",
    modelRef: "prv_agy/gemini-4-neon",
    baseURL: "",
    apiKey: "",
    organizationId: "",
    reasoningEffort: "high",
    supportsReasoning: true,
    serviceTier: "",
    acp: { preset: "agy", command: "agy", args: ["acp"] }
  };

  const { wakeAndWait } = createTestWakeScheduler({
    agentStore: env.agentStore,
    sse: stub<AgentSseEmitter>({
      emit: (event, data) => { emitted.push({ event, data }); }
    }),
    turnCandidatesForThread: () => [{ kind: "acp", target: agyTarget }],
    providerDisplayName: (id) => (id === "prv_agy" ? "Antigravity" : id),
    onAcpCompacted: (tid, seq) => extractor1.extractCliCompactedPrefix(tid, seq),
    acpRunner: stub<AcpTurnRunner>({
      runTurn: async () => {
        env!.agentStore.appendMessage({
          threadId: thread.id,
          role: "assistant",
          source: "self",
          content: { type: "assistant", text: "post-compaction answer" }
        });
        return {
          stepCount: 1,
          acpCompaction: {
            tokensBefore: 492_000,
            tokensAfter: 94_000,
            extractedThroughSeq: m3.seq
          }
        };
      }
    }),
    llmModel: createMockLLM([]),
    llmForThread: () => { throw new Error("native llm unused"); }
  });

  await wakeAndWait(thread.id, "user", m3.id);
  // Wait for background extraction queue to settle.
  for (let i = 0; i < 40 && extractor1.inFlight(thread.id); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  // 1. Notice was persisted as role="system", source="acp-compaction" and emitted via SSE.
  const all = env.agentStore.getMessagesSince(thread.id, 0);
  const noticeRow = all.find((m) => m.role === "system" && m.source === "acp-compaction");
  expect(noticeRow).toBeDefined();
  expect(acpCompactionOf(noticeRow!.content)).toEqual({
    providerName: "Antigravity",
    model: "gemini-4-neon",
    preset: "agy",
    tokensBefore: 492_000,
    tokensAfter: 94_000,
    extractedThroughSeq: m3.seq
  });
  expect(
    emitted.some(
      (e) => e.event === SSE_EVENTS.agentMessageAppended && (e.data as { message?: { id?: string } }).message?.id === noticeRow!.id
    )
  ).toBe(true);
  // getLastTurnMessage skips the acp-compaction system notice.
  expect(env.agentStore.getLastTurnMessage(thread.id)?.content).toMatchObject({
    type: "assistant",
    text: "post-compaction answer"
  });
  // Persisted watermark matches m3.seq.
  expect(env.agentStore.getLatestAcpCompactionExtractedSeq(thread.id)).toBe(m3.seq);

  // 2. First extraction received the pre-compaction prefix (m1..m3), NOT the post-compaction answer.
  expect(extractedBatches).toHaveLength(1);
  expect(extractedBatches[0]).toContain("remember alpha");
  expect(extractedBatches[0]).not.toContain("post-compaction answer");

  // 3. Simulate a server restart with a fresh extractor: later archive/compaction extraction
  //    reads the persisted watermark from SQLite and skips m1..m3, extracting only newer rows.
  const extractor2 = makeExtractor();
  const activeAfter = env.agentStore.getActiveMessages(thread.id);
  expect(activeAfter.some((m) => m.id === m1.id || m.id === m2.id)).toBe(true);
  extractor2.extractWindow(thread.id, "thread_archive", activeAfter);
  for (let i = 0; i < 40 && extractor2.inFlight(thread.id); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(extractedBatches).toHaveLength(2);
  expect(extractedBatches[1]).toContain("post-compaction answer");
  expect(extractedBatches[1]).not.toContain("remember alpha");
});

test("failed session/load fallback releases the ACP process, compacts oversized history, restores runtime context, and reacquires a fresh process before packing the replay", async () => {
  env = freshStoresEnv("md-acp-load-fail-compact-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const sessionStore = new AcpSessionStore(env.store.db);
  const mcpServer = new MandateMcpServer();
  const listeners = new Map<string, Set<(u: acp.SessionUpdate) => void>>();
  const emit = (sessionId: string, update: acp.SessionUpdate) => {
    for (const fn of listeners.get(sessionId) ?? []) fn(update);
  };

  const agyTarget: ResolvedProviderConfig = {
    provider: "acp",
    providerType: "acp",
    providerName: "prv_agy",
    model: "gemini-4-neon",
    modelRef: "prv_agy/gemini-4-neon",
    baseURL: "",
    apiKey: "",
    organizationId: "",
    reasoningEffort: "provider-default",
    supportsReasoning: true,
    serviceTier: "",
    acp: { preset: "agy", command: "agy", args: ["acp"] }
  };

  let failLoad = false;
  let loadCapabilityEnabled = true;
  let loadCalls = 0;
  let createCalls = 0;
  let activeCheckouts = 0;
  let checkoutsDuringCompaction = -1;
  let lastPromptText = "";
  let createdOnClosedProcess = false;
  let proc = {
    closed: false,
    config: agyTarget.acp!,
    initResult: { agentCapabilities: { loadSession: true, promptCapabilities: { image: false } } }
  } as unknown as ManagedAcpProcess;

  const clientManager = stub<AcpClientManager>({
    ensureProcess: async () => {
      if (proc.closed) {
        proc = {
          closed: false,
          config: agyTarget.acp!,
          initResult: { agentCapabilities: { loadSession: loadCapabilityEnabled, promptCapabilities: { image: false } } }
        } as unknown as ManagedAcpProcess;
      }
      return proc;
    },
    beginTurn: () => { activeCheckouts += 1; },
    endTurn: () => { activeCheckouts -= 1; },
    createSession: async (managed) => {
      if (managed.closed) createdOnClosedProcess = true;
      createCalls += 1;
      return {
        sessionId: `sess_${createCalls}`,
        systemPromptApplied: true,
        currentModelId: "gemini-4-neon",
        availableModelIds: ["gemini-4-neon"],
        configOptions: []
      };
    },
    loadSession: async () => {
      loadCalls += 1;
      return failLoad ? null : {
        sessionId: "sess_1",
        systemPromptApplied: true,
        currentModelId: "gemini-4-neon",
        availableModelIds: ["gemini-4-neon"],
        configOptions: []
      };
    },
    applyModelAndEffort: async (_m, _meta, model) => ({ modelId: model, thoughtLevel: null }),
    subscribeSession: (_m, sessionId, fn) => {
      const set = listeners.get(sessionId) ?? new Set();
      set.add(fn);
      listeners.set(sessionId, set);
      return () => set.delete(fn);
    },
    subscribePermissionRejection: () => () => {},
    prompt: async (_m, sessionId, blocks) => {
      lastPromptText = blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      emit(sessionId, { sessionUpdate: "usage_update", used: 90_000, size: 1_048_576 } as acp.SessionUpdate);
      emit(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } as acp.SessionUpdate);
      return { stopReason: "end_turn" };
    }
  });

  const baseCompactionModel = createMockLLM([{ text: "Fallback summary preserving earliest notes" }], { mode: "stream" });
  const controller = createAgentCompressionController({
    config: configWithThreshold(150_000),
    store: env.store,
    agentStore: env.agentStore,
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    extractWindow: () => {},
    cursors: { resetThread: () => {} },
    buildSystemPrompt: () => "sys",
    compressionForThread: () => ({
      model: {
        ...baseCompactionModel,
        doStream: async (opts: unknown) => {
          checkoutsDuringCompaction = activeCheckouts;
          // Simulate nested compaction on another ACP backend terminating the previous process.
          proc.closed = true;
          return baseCompactionModel.doStream(opts as never);
        }
      } as never,
      provider: "openai-compatible",
      supportsReasoning: false,
      recorder: new AgentLlmCallRecorder({ store: env!.store, provider: "mock", model: "m", baseURL: "", apiMode: "streamText" })
    }),
    acpCompaction: {
      planForThread: () => ({ targets: [], preferColdNativeFallback: true }),
      compactSession: async () => { throw new Error("unused"); },
      contextWindowForThread: () => 1_048_576,
      willReplayFullHistory: () => runner.willReplayFullHistory(thread.id, agyTarget)
    }
  });

  const runner = new AcpTurnRunner({
    agentStore: env.agentStore,
    sessionStore,
    clientManager,
    mcpServer,
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    buildSystemPrompt: () => "sys",
    buildToolScope: () => ({ kind: "manager", managerDir: process.cwd(), projectWorkingDirs: [] }),
    toolDefinitionsForThread: () => [],
    toolDispatcherForThread: () => stub<ToolDispatcher>({ dispatch: async () => ({ result: "ok" }) }),
    createCallRecorder: (target) => new AgentLlmCallRecorder({
      store: env!.store,
      provider: "acp",
      providerId: target.providerName,
      providerName: target.providerName,
      providerType: "acp",
      model: target.model,
      baseURL: "",
      apiMode: "acp"
    })
  });

  const { wakeAndWait } = createTestWakeScheduler({
    agentStore: env.agentStore,
    acpRunner: runner,
    turnCandidatesForThread: () => [{ kind: "acp", target: agyTarget }],
    beforeModelCallHook: (tid, info) => controller.beforeModelCallHook(tid, info),
    onBeforeFullReplay: (tid, wid, opts) => controller.compactBeforeFullReplay(tid, wid, opts),
    buildInitialContext: () => "INITIAL_CONTEXT_SENTINEL",
    buildRuntimeContext: () => "RUNTIME_TASKS_SENTINEL",
    llmModel: createMockLLM([]),
    llmForThread: () => { throw new Error("native unused"); }
  });

  // Turn 1 establishes a resumable session with oversized SQLite history (~230K tokens > 150K threshold).
  const m1 = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "historical-note-0: " + "detail ".repeat(140_000) } });
  await wakeAndWait(thread.id, "user", m1.id);
  expect(createCalls).toBe(1);

  // Idle-evict subprocess: willReplayFullHistory optimistically returns false.
  proc.closed = true;
  expect(runner.willReplayFullHistory(thread.id, agyTarget)).toBe(false);

  // On turn 2, even if the relaunched CLI drops loadSession support and loadSession returns null,
  // runner still releases checkout, WakeScheduler compacts (even closing the prior process) and
  // restores runtime context, then reacquires a fresh process for createSession.
  failLoad = true;
  loadCapabilityEnabled = false;
  const m2 = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "follow-up after eviction" } });
  await wakeAndWait(thread.id, "user", m2.id);

  expect(loadCalls).toBe(1);
  expect(createCalls).toBe(2);
  expect(checkoutsDuringCompaction).toBe(0);
  expect(createdOnClosedProcess).toBe(false);
  expect(env.agentStore.getActiveMessages(thread.id).some((m) => m.content.type === "summary")).toBe(true);
  expect(lastPromptText).toContain("Fallback summary preserving earliest notes");
  expect(lastPromptText).toContain("INITIAL_CONTEXT_SENTINEL");
  expect(lastPromptText).toContain("RUNTIME_TASKS_SENTINEL");
  expect(lastPromptText).toContain("follow-up after eviction");
  await runner.dispose();
});

test("mid-step fallback from a CLI-compacted warm ACP session to a native model compacts oversized history before the native request", async () => {
  env = freshStoresEnv("md-acp-midstep-native-compact-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "old-bulk: " + "payload ".repeat(200_000) } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "ack" } });
  const trigger = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "run with fallback" } });

  // Previous ACP turn had CLI compaction down to 50K while SQLite still holds ~330K tokens (> 200K threshold).
  const prevCall = env.store.startLlmCall({
    purpose: "agent_wake_step",
    scopeType: "agent_thread",
    scopeId: thread.id,
    provider: "acp",
    providerId: "prv_agy",
    providerName: "prv_agy",
    model: "gemini-4-neon"
  });
  env.store.finishLlmCall(prevCall.id, {
    status: "succeeded",
    inputTokens: 50_000,
    outputTokens: 100,
    metadataJson: {
      promptMaxSeq: trigger.seq,
      contextInputTokens: 50_000,
      acpContextWindowTokens: 1_048_576,
      acpCompacted: true
    }
  });

  const agyTarget: ResolvedProviderConfig = {
    provider: "acp",
    providerType: "acp",
    providerName: "prv_agy",
    model: "gemini-4-neon",
    modelRef: "prv_agy/gemini-4-neon",
    baseURL: "",
    apiKey: "",
    organizationId: "",
    reasoningEffort: "provider-default",
    supportsReasoning: true,
    serviceTier: "",
    acp: { preset: "agy", command: "agy", args: ["acp"] }
  };

  let nativePromptJson = "";
  const baseNative = createMockLLM([{ text: "Native fallback succeeded" }], { mode: "stream" });
  const nativeModel = {
    ...baseNative,
    doStream: async (opts: { prompt: unknown }) => {
      nativePromptJson = JSON.stringify(opts.prompt);
      return baseNative.doStream(opts as never);
    }
  };

  const controller = createAgentCompressionController({
    config: configWithThreshold(200_000),
    store: env.store,
    agentStore: env.agentStore,
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    extractWindow: () => {},
    cursors: { resetThread: () => {} },
    buildSystemPrompt: () => "sys",
    compressionForThread: () => ({
      model: createMockLLM([{ text: "Mid-step fallback summary" }], { mode: "stream" }),
      provider: "openai-compatible",
      supportsReasoning: false,
      recorder: new AgentLlmCallRecorder({ store: env!.store, provider: "mock", model: "m", baseURL: "", apiMode: "streamText" })
    }),
    acpCompaction: {
      planForThread: () => ({ targets: [], preferColdNativeFallback: true }),
      compactSession: async () => { throw new Error("unused"); },
      contextWindowForThread: () => 1_048_576,
      // Warm ACP session at prepareStep -> beforeModelCallHook skips compaction.
      willReplayFullHistory: () => false
    }
  });

  const { wakeAndWait } = createTestWakeScheduler({
    agentStore: env.agentStore,
    acpRunner: stub<AcpTurnRunner>({
      willReplayFullHistory: () => false,
      runTurn: async () => {
        throw Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
      }
    }),
    turnCandidatesForThread: () => [
      { kind: "acp", target: agyTarget },
      {
        kind: "native",
        candidate: {
          model: nativeModel as never,
          meta: { provider: "openai", providerName: "prv_native", model: "gpt-fallback" },
          supportsImageInput: true
        }
      }
    ],
    beforeModelCallHook: (tid, info) => controller.beforeModelCallHook(tid, info),
    onBeforeFullReplay: (tid, wid, opts) => controller.compactBeforeFullReplay(tid, wid, opts),
    buildInitialContext: () => "INITIAL_CONTEXT_NATIVE",
    buildRuntimeContext: () => "RUNTIME_TASKS_NATIVE",
    llmModel: nativeModel as never,
    llmForThread: () => ({ model: nativeModel as never })
  });

  await wakeAndWait(thread.id, "user", trigger.id);

  expect(env.agentStore.getActiveMessages(thread.id).some((m) => m.content.type === "summary")).toBe(true);
  expect(nativePromptJson).toContain("Mid-step fallback summary");
  expect(nativePromptJson).toContain("INITIAL_CONTEXT_NATIVE");
  expect(nativePromptJson).toContain("RUNTIME_TASKS_NATIVE");
  expect(nativePromptJson).not.toContain("old-bulk:");
});
