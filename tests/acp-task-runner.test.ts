import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
import { AcpClientManager } from "../src/server/modules/acp/acp-client-manager.js";
import { AcpSessionStore } from "../src/server/modules/acp/acp-session-store.js";
import { AcpTaskRunner } from "../src/server/modules/acp/acp-task-runner.js";
import { AcpImageUnsupportedError, AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { SideChatService } from "../src/server/modules/side-chat/side-chat-service.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import { createDisabledLanguageModel } from "../src/server/modules/llm/ai-sdk-model-factory.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import type { AcpProviderConfig } from "../src/shared/settings.js";

const MOCK_ACP_AGENT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "./helpers/mock-acp-agent.ts"
);

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function mockAcpConfig(overrides: Partial<AcpProviderConfig> = {}): AcpProviderConfig {
  return {
    preset: "custom",
    command: process.execPath,
    args: [MOCK_ACP_AGENT],
    ...overrides
  };
}

function mockAcpTarget(overrides: Partial<ResolvedProviderConfig> = {}): ResolvedProviderConfig {
  return {
    provider: "acp",
    providerType: "acp",
    providerName: "mockacp",
    model: "mock-pro",
    modelRef: "mockacp/mock-pro",
    baseURL: "",
    organizationId: "",
    apiKey: "",
    reasoningEffort: "medium",
    serviceTier: "",
    acp: mockAcpConfig(),
    ...overrides
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AcpTaskRunner and side-chat ACP support", () => {
  test("AcpTaskRunner executes 0-tool one-shot tasks, records llm_calls, and terminates subprocess", async () => {
    const dir = makeTempDir("mandate-acp-task-0tool-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());

    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    cleanups.push(() => clientManager.dispose());
    cleanups.push(() => mcpServer.dispose());

    const runner = new AcpTaskRunner({ clientManager, mcpServer });
    const target = mockAcpTarget();
    const recorder = new AgentLlmCallRecorder({
      store,
      provider: target.providerName,
      model: target.model,
      baseURL: "",
      apiMode: "acp"
    });

    const outcome = await runner.run({
      runId: "acp_extract_1",
      target,
      cwd: dir,
      system: "Extract structured memory JSON.",
      prompt: "Summarize this conversation.",
      purpose: "memory_extraction",
      scopeType: "agent_thread",
      scopeId: "thr_extract_1",
      recorder
    });

    expect(outcome.cutOff).toBe(false);
    expect(outcome.stopReason).toBe("end_turn");
    expect(outcome.text).toContain("ECHO(mock-pro/medium): Summarize this conversation.");
    expect(outcome.callId).toBeTruthy();
    // Ephemeral subprocess is terminated immediately after completion.
    expect(clientManager.hasLiveProcess("acp_extract_1")).toBe(false);

    const row = store.db
      .query("SELECT purpose, scope_type, scope_id, status, provider, model FROM llm_calls WHERE id = ?")
      .get(outcome.callId!) as {
      purpose: string;
      scope_type: string;
      scope_id: string;
      status: string;
      provider: string;
      model: string;
    };
    expect(row).toEqual({
      purpose: "memory_extraction",
      scope_type: "agent_thread",
      scope_id: "thr_extract_1",
      status: "succeeded",
      provider: "mockacp",
      model: "mock-pro"
    });
  });

  test("AcpTaskRunner executes scoped MCP tools with spoolResults=false and enforces beforeToolCall gate", async () => {
    const dir = makeTempDir("mandate-acp-task-tools-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());

    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    cleanups.push(() => clientManager.dispose());
    cleanups.push(() => mcpServer.dispose());

    const runner = new AcpTaskRunner({ clientManager, mcpServer });
    const target = mockAcpTarget();
    const recorder = new AgentLlmCallRecorder({
      store,
      provider: target.providerName,
      model: target.model,
      baseURL: "",
      apiMode: "acp"
    });

    // Exceeds both MandateMcpServer's 8 KiB cap and ToolDispatcher's 30k default cap.
    const bigPayload = "X".repeat(40_000);
    const registry = new ToolRegistry();
    registry.register({
      name: "echo_note",
      description: "Echo a large payload without spooling",
      parameters: z.object({ note: z.string() }),
      handler: async ({ note }) => ({ echoed: note, payload: bigPayload })
    });
    const dispatcher = new ToolDispatcher(registry);
    const executed: string[] = [];

    const okOutcome = await runner.run({
      runId: "acp_tidy_1",
      target,
      cwd: dir,
      system: "Tidy skills using provided tools.",
      prompt: "TEST_MCP_TOOL",
      purpose: "skill_tidy",
      scopeType: "skill_tidy",
      scopeId: "tidy_1",
      recorder,
      tools: {
        definitions: registry.definitions,
        dispatcher,
        toolScope: { kind: "manager", managerDir: dir, projectWorkingDirs: [] },
        spoolResults: false,
        onToolExecuted: (event) => executed.push(event.call.toolName)
      }
    });

    expect(executed).toEqual(["echo_note"]);
    // With spoolResults=false, the 40KB payload stays inline through both ToolDispatcher and MandateMcpServer.
    expect(okOutcome.text).toContain("MCP_OK");
    expect(okOutcome.text.length).toBeGreaterThan(40_000);
    expect(okOutcome.text).not.toContain("Output saved to");
    expect(clientManager.hasLiveProcess("acp_tidy_1")).toBe(false);

    // beforeToolCall gate rejects disallowed calls before dispatch.
    const gatedExecuted: string[] = [];
    const gatedOutcome = await runner.run({
      runId: "acp_dream_gated",
      target,
      cwd: dir,
      system: "Dream memory check.",
      prompt: "TEST_MCP_TOOL",
      purpose: "memory_dream",
      scopeType: "memory",
      scopeId: "global",
      recorder,
      tools: {
        definitions: registry.definitions,
        dispatcher,
        toolScope: { kind: "manager", managerDir: dir, projectWorkingDirs: [] },
        beforeToolCall: (call) => (call.toolName === "echo_note" ? "Room used up; call write_brief now." : null),
        onToolExecuted: (event) => {
          if (!("isError" in event.outcome)) gatedExecuted.push(event.call.toolName);
        }
      }
    });
    expect(gatedExecuted).toEqual([]);
    expect(gatedOutcome.text).toContain("Room used up; call write_brief now.");
  });

  test("AcpTaskRunner recovers from silent built-in tool rejection and reports max_tokens cutOff", async () => {
    const dir = makeTempDir("mandate-acp-task-recover-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());

    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    cleanups.push(() => clientManager.dispose());
    cleanups.push(() => mcpServer.dispose());

    const runner = new AcpTaskRunner({ clientManager, mcpServer });
    const target = mockAcpTarget();
    const recorder = new AgentLlmCallRecorder({
      store,
      provider: target.providerName,
      model: target.model,
      baseURL: "",
      apiMode: "acp"
    });

    const recovered = await runner.run({
      runId: "acp_recover_1",
      target,
      cwd: dir,
      system: "Return text only.",
      prompt: "TEST_BUILTIN_SILENT_ABORT",
      purpose: "memory_extraction",
      scopeType: "agent_thread",
      scopeId: "thr_rec",
      recorder
    });
    expect(recovered.cutOff).toBe(false);
    expect(recovered.text).toContain("RECOVERED_AFTER_BUILTIN_DENY");

    const cutOffOutcome = await runner.run({
      runId: "acp_cutoff_1",
      target,
      cwd: dir,
      system: "Return text only.",
      prompt: "TEST_MAX_TOKENS",
      purpose: "memory_extraction",
      scopeType: "agent_thread",
      scopeId: "thr_cut",
      recorder
    });
    expect(cutOffOutcome.cutOff).toBe(true);
    expect(cutOffOutcome.stopReason).toBe("max_tokens");
  });

  test("AcpTurnRunner.summarizeSideChat rides warm ACP session, blocks MCP tools, records side_chat, and invalidates session", async () => {
    const dir = makeTempDir("mandate-acp-sidechat-sum-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());
    const agentStore = new AgentStore(store.db);
    const sideThread = agentStore.createSideChatThread();
    agentStore.appendMessage({
      threadId: sideThread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Let's inspect this side idea." }
    });

    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    cleanups.push(() => clientManager.dispose());
    cleanups.push(() => mcpServer.dispose());

    const registry = new ToolRegistry();
    let toolDispatched = 0;
    registry.register({
      name: "echo_note",
      description: "Echo",
      parameters: z.object({ note: z.string() }),
      handler: async ({ note }) => {
        toolDispatched++;
        return { note };
      }
    });
    const dispatcher = new ToolDispatcher(registry);
    const target = mockAcpTarget();

    const turnRunner = new AcpTurnRunner({
      agentStore,
      sessionStore: new AcpSessionStore(store.db),
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      buildSystemPrompt: () => "Side chat system prompt",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => registry.definitions,
      toolDispatcherForThread: () => dispatcher,
      createCallRecorder: (t) =>
        new AgentLlmCallRecorder({
          store,
          provider: t.providerName,
          model: t.model,
          baseURL: "",
          apiMode: "acp"
        })
    });
    cleanups.push(() => turnRunner.dispose());

    // First run a normal turn so the ACP session is warm.
    await turnRunner.runTurn({
      threadId: sideThread.id,
      wakeId: "wake_side_1",
      target,
      signal: new AbortController().signal
    });
    expect(turnRunner.hasLiveSession(sideThread.id)).toBe(true);

    const summary = await turnRunner.summarizeSideChat({
      threadId: sideThread.id,
      target,
      promptText: "Summarize this side chat. TEST_COMPACT_TRY_MCP"
    });

    expect(summary.cutOff).toBe(false);
    expect(summary.text).toContain("Tools are disabled while summarizing this side chat");
    expect(toolDispatched).toBe(0);
    // Session is invalidated afterward so summary prompt never lingers.
    expect(turnRunner.hasLiveSession(sideThread.id)).toBe(false);

    const calls = store.db
      .query("SELECT purpose, status FROM llm_calls WHERE scope_id = ? ORDER BY created_at ASC")
      .all(sideThread.id) as Array<{ purpose: string; status: string }>;
    expect(calls.some((c) => c.purpose === "side_chat" && c.status === "succeeded")).toBe(true);
  });

  test("SideChatService.summary runs ACP targets and falls back cleanly on mixed ACP/native chains", async () => {
    const dir = makeTempDir("mandate-sidechat-svc-acp-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());
    const agentStore = new AgentStore(store.db);

    const target = mockAcpTarget();
    const pauses = new ModelPauses();
    const calls: string[] = [];
    let acpBehavior: "ok" | "fail" | "cutoff" = "ok";

    let threadBusy = false;
    let holdReleases = 0;

    const makeService = (includeNativeFallback: boolean) =>
      new SideChatService({
        agentStore,
        modelPauses: pauses,
        backgroundTasks: { countRunning: () => 0 },
        queue: {
          flushQueuedIntoThread: () => [],
          submitThreadUserMessage: () => ({ queued: false, threadId: "", messageId: "", wakeId: null })
        },
        sends: { add: () => {}, remove: () => {}, list: () => [] },
        deletion: { deleteSideChat: () => ({ ok: true, deleted: { threads: 1, workers: 0, canvases: 0 } }), sideChatStillWorking: () => false },
        sse: { emit: () => {} },
        turnRunning: () => false,
        stopWork: () => {},
        stepPrompt: async () => ({
          system: "sys",
          systemContent: "sys",
          tools: {},
          messages: [],
          promptMaxSeq: 0,
          candidates: [
            {
              model: createDisabledLanguageModel("mock"),
              meta: { provider: "openai", providerName: "openai", model: "gpt-5" }
            }
          ],
          messagesFor: () => []
        }),
        callModel: async () => {
          calls.push("native:openai/gpt-5");
          return { text: "Native fallback summary", cutOff: false };
        },
        acpSummary: {
          holdThread: () => (threadBusy ? null : () => { holdReleases++; }),
          turnCandidates: () => [
            { kind: "acp", target },
            ...(includeNativeFallback
              ? [
                  {
                    kind: "native" as const,
                    candidate: {
                      model: createDisabledLanguageModel("mock"),
                      meta: { provider: "openai", providerName: "openai", model: "gpt-5" }
                    }
                  }
                ]
              : [])
          ],
          liveSession: () => null,
          summarizeSession: async () => {
            calls.push(`acp:${target.modelRef}`);
            if (acpBehavior === "fail") throw new Error("ACP unavailable");
            if (acpBehavior === "cutoff") return { text: "partial", cutOff: true };
            return { text: "  ACP summary result  ", cutOff: false };
          }
        },
        archiveDir: () => dir,
        timeZone: "UTC",
        now: () => new Date("2026-12-08T00:00:00Z"),
        wait: async () => {}
      });

    const svcAcpOnly = makeService(false);
    const side1 = svcAcpOnly.open();
    const okRes = await svcAcpOnly.summary(side1.id);
    expect(okRes).toEqual({ summary: "ACP summary result" });
    expect(calls).toEqual(["acp:mockacp/mock-pro"]);
    expect(holdReleases).toBe(1);

    // When an ACP turn is currently holding the thread, ACP-only summary refuses
    // with 409 instead of colliding with the live ACP session.
    calls.length = 0;
    threadBusy = true;
    const busyRes = await svcAcpOnly.summary(side1.id);
    expect(busyRes).toEqual({
      error: "This side chat is still replying. Wait for it to finish and try again.",
      status: 409
    });
    expect(calls).toEqual([]);

    // With a native fallback present, a busy ACP thread uses native without touching the ACP session.
    const svcMixedBusy = makeService(true);
    const busyFallbackRes = await svcMixedBusy.summary(side1.id);
    expect(busyFallbackRes).toEqual({ summary: "Native fallback summary" });
    expect(calls).toEqual(["native:openai/gpt-5"]);
    threadBusy = false;

    acpBehavior = "cutoff";
    const cutRes = await svcAcpOnly.summary(side1.id);
    expect(cutRes).toEqual({ error: "Cut off at the output token limit.", status: 502 });

    // Mixed ACP -> native fallback succeeds via native when ACP fails.
    calls.length = 0;
    acpBehavior = "fail";
    const svcMixed = makeService(true);
    const fbRes = await svcMixed.summary(side1.id);
    expect(fbRes).toEqual({ summary: "Native fallback summary" });
    expect(calls).toEqual(["acp:mockacp/mock-pro", "native:openai/gpt-5"]);
  });

  test("SideChatService.summary enforces image eligibility on mixed ACP/native chains", async () => {
    const dir = makeTempDir("mandate-sidechat-img-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());
    const agentStore = new AgentStore(store.db);

    const target = mockAcpTarget();
    const tried: string[] = [];
    let receivedRequireImage: boolean | undefined;
    let receivedStepPromptOpts: { includeImages?: boolean; includeToolResultImages?: boolean } | undefined;

    const svc = new SideChatService({
      agentStore,
      backgroundTasks: { countRunning: () => 0 },
      queue: {
        flushQueuedIntoThread: () => [],
        submitThreadUserMessage: () => ({ queued: false, threadId: "", messageId: "", wakeId: null })
      },
      sends: { add: () => {}, remove: () => {}, list: () => [] },
      deletion: { deleteSideChat: () => ({ ok: true, deleted: { threads: 1, workers: 0, canvases: 0 } }), sideChatStillWorking: () => false },
      sse: { emit: () => {} },
      turnRunning: () => false,
      stopWork: () => {},
      stepPrompt: async (_id, opts) => {
        receivedStepPromptOpts = opts;
        return {
          system: "sys",
          systemContent: "sys",
          tools: {},
          messages: [],
          promptMaxSeq: 0,
          candidates: [],
          messagesFor: () => []
        };
      },
      callModel: async ({ candidate }) => {
        tried.push(`native:${candidate.meta?.model}`);
        return { text: "Vision summary", cutOff: false };
      },
      acpSummary: {
        holdThread: () => () => {},
        turnCandidates: () => [
          { kind: "acp", target },
          {
            kind: "native",
            candidate: {
              model: createDisabledLanguageModel("mock"),
              supportsImageInput: true,
              supportsToolResultImages: false,
              meta: { provider: "openai", providerName: "openai", model: "no-tool-images" }
            }
          },
          {
            kind: "native",
            candidate: {
              model: createDisabledLanguageModel("mock"),
              supportsImageInput: true,
              supportsToolResultImages: true,
              meta: { provider: "openai", providerName: "openai", model: "vision-model" }
            }
          }
        ],
        liveSession: () => null,
        supportsImage: () => true,
        summarizeSession: async (input) => {
          tried.push(`acp:${input.target.modelRef}`);
          receivedRequireImage = input.requireImageSupport;
          throw new Error("ACP runtime lacks image support");
        }
      },
      archiveDir: () => dir,
      timeZone: "UTC",
      now: () => new Date("2026-12-08T00:00:00Z"),
      wait: async () => {}
    });

    const side = svc.open();
    agentStore.appendMessage({
      threadId: side.id,
      role: "tool",
      source: "self",
      content: {
        type: "tool_result",
        toolCallId: "tc_img",
        toolName: "read",
        result: {
          type: "view_image_result",
          message: "Read shot.png",
          image: { id: "img_1", type: "image", mediaType: "image/png", name: "shot.png", displayPath: "shot.png", data: "", sizeBytes: 0 }
        }
      }
    });

    const res = await svc.summary(side.id);
    expect(res).toEqual({ summary: "Vision summary" });
    expect(receivedRequireImage).toBe(true);
    expect(receivedStepPromptOpts).toEqual({ includeImages: true, includeToolResultImages: true });
    expect(tried).toEqual(["acp:mockacp/mock-pro", "native:vision-model"]);

    // When a leading native vision candidate is paused and a trailing ACP
    // candidate fails runtime image checks, reconsider the paused native model.
    const pauses = new ModelPauses();
    for (let i = 0; i < 3; i++) {
      pauses.end("openai/vision-model", null, {
        error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 })
      });
    }
    const pausedTried: string[] = [];
    const pausedSvc = new SideChatService({
      agentStore,
      modelPauses: pauses,
      backgroundTasks: { countRunning: () => 0 },
      queue: {
        flushQueuedIntoThread: () => [],
        submitThreadUserMessage: () => ({ queued: false, threadId: "", messageId: "", wakeId: null })
      },
      sends: { add: () => {}, remove: () => {}, list: () => [] },
      deletion: { deleteSideChat: () => ({ ok: true, deleted: { threads: 1, workers: 0, canvases: 0 } }), sideChatStillWorking: () => false },
      sse: { emit: () => {} },
      turnRunning: () => false,
      stopWork: () => {},
      stepPrompt: async () => ({
        system: "sys",
        systemContent: "sys",
        tools: {},
        messages: [],
        promptMaxSeq: 0,
        candidates: [],
        messagesFor: () => []
      }),
      callModel: async ({ candidate }) => {
        pausedTried.push(`native:${candidate.meta?.model}`);
        return { text: "Recovered paused vision summary", cutOff: false };
      },
      acpSummary: {
        holdThread: () => () => {},
        turnCandidates: () => [
          {
            kind: "native",
            candidate: {
              model: createDisabledLanguageModel("mock"),
              supportsImageInput: true,
              supportsToolResultImages: true,
              meta: { provider: "openai", providerName: "openai", model: "vision-model" }
            }
          },
          { kind: "acp", target }
        ],
        liveSession: () => null,
        supportsImage: () => true,
        summarizeSession: async (input) => {
          pausedTried.push(`acp:${input.target.modelRef}`);
          throw new AcpImageUnsupportedError(input.target.modelRef);
        }
      },
      archiveDir: () => dir,
      timeZone: "UTC",
      now: () => new Date("2026-12-08T00:00:00Z"),
      wait: async () => {}
    });
    const pausedRes = await pausedSvc.summary(side.id);
    expect(pausedRes).toEqual({ summary: "Recovered paused vision summary" });
    expect(pausedTried).toEqual(["acp:mockacp/mock-pro", "native:vision-model"]);
  });

  test("AcpTaskRunner aborts in-flight MCP tool on total timeout and preserves cancelled usage", async () => {
    const dir = makeTempDir("mandate-acp-task-edge-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());

    const target = mockAcpTarget();
    const mcpServer = new MandateMcpServer();
    cleanups.push(() => mcpServer.dispose());

    // 1) Cancellation preserves provider-reported usage on failed call record.
    const recorded: Array<{ status?: string; usage?: unknown }> = [];
    const fakeCancelManager = {
      ensureProcess: async () => ({ config: target.acp!, initResult: { agentCapabilities: {} }, closed: false }),
      beginTurn() {},
      endTurn() {},
      terminateThread() {},
      terminateProcess() {},
      cancel: async () => {},
      releaseSession() {},
      createSession: async () => ({ sessionId: "sess_cancel", configOptions: [], availableModelIds: [], currentModelId: null, systemPromptApplied: true }),
      applyModelAndEffort: async () => ({ modelId: target.model, thoughtLevel: null }),
      subscribeSession: () => () => {},
      subscribePermissionRejection: () => () => {},
      prompt: async () => ({ stopReason: "cancelled", usage: { inputTokens: 600, outputTokens: 25 } })
    } as unknown as AcpClientManager;

    const cancelRunner = new AcpTaskRunner({ clientManager: fakeCancelManager, mcpServer });
    await expect(
      cancelRunner.run({
        runId: "acp_cancel_usage",
        target,
        cwd: dir,
        system: "sys",
        prompt: "hi",
        purpose: "memory_extraction",
        scopeType: "agent_thread",
        scopeId: "thr_c",
        recorder: {
          startCall: () => "call_c",
          finishCall: (_id: string | null, res: { status?: string; usage?: unknown }) => recorded.push(res)
        } as unknown as AgentLlmCallRecorder
      })
    ).rejects.toThrow("Stopped by user.");
    expect(recorded[0]?.status).toBe("failed");
    expect((recorded[0]?.usage as { inputTokens?: number; outputTokens?: number })?.inputTokens).toBe(600);
    expect((recorded[0]?.usage as { inputTokens?: number; outputTokens?: number })?.outputTokens).toBe(25);

    // 2) Total timeout aborts cancellation-aware in-flight MCP tool so drainTurn finishes promptly.
    let toolAborted = false;
    const registry = new ToolRegistry();
    registry.register({
      name: "slow_tool",
      description: "Waits until aborted",
      parameters: z.object({}),
      handler: async (_args, ctx) =>
        new Promise<string>((resolve) => {
          ctx.signal?.addEventListener("abort", () => {
            toolAborted = true;
            resolve("aborted");
          }, { once: true });
        })
    });
    const dispatcher = new ToolDispatcher(registry);
    let invokeRef: ((name: string, args: unknown) => Promise<unknown>) | undefined;
    const fakeTimeoutManager = {
      ensureProcess: async () => ({ config: { ...target.acp!, preset: "codex" as const }, initResult: { agentCapabilities: {} }, closed: false }),
      beginTurn() {},
      endTurn() {},
      terminateThread() {},
      terminateProcess() {},
      cancel: async () => {},
      releaseSession() {},
      createSession: async (_m: unknown, opts: { invokeTool?: (name: string, args: unknown) => Promise<unknown> }) => {
        invokeRef = opts.invokeTool;
        return { sessionId: "sess_to", configOptions: [], availableModelIds: [], currentModelId: null, systemPromptApplied: true };
      },
      applyModelAndEffort: async () => ({ modelId: target.model, thoughtLevel: null }),
      subscribeSession: () => () => {},
      subscribePermissionRejection: () => () => {},
      prompt: async () => {
        // Resolve prompt immediately while local MCP tool stays in-flight to verify
        // drainTurn() also honors totalTimeoutMs and aborts the handler.
        void invokeRef?.("slow_tool", {});
        return { stopReason: "end_turn" as const };
      }
    } as unknown as AcpClientManager;

    const timeoutRunner = new AcpTaskRunner({ clientManager: fakeTimeoutManager, mcpServer });
    await expect(
      timeoutRunner.run({
        runId: "acp_timeout_tool",
        target: mockAcpTarget({ acp: mockAcpConfig({ preset: "codex" }) }),
        cwd: dir,
        system: "sys",
        prompt: "hi",
        purpose: "memory_dream",
        scopeType: "memory",
        scopeId: "global",
        totalTimeoutMs: 40,
        tools: {
          definitions: registry.definitions,
          dispatcher,
          toolScope: { kind: "manager", managerDir: dir, projectWorkingDirs: [] }
        },
        recorder: { startCall: () => "call_t", finishCall: () => {} } as unknown as AgentLlmCallRecorder
      })
    ).rejects.toThrow("exceeded total timeout");
    expect(toolAborted).toBe(true);
  });
});
