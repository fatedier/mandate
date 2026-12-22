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

  test("AcpTaskRunner counts maxSteps per tool wave, allows soft-limit finish tools, and enforces hard tool-call caps", async () => {
    const dir = makeTempDir("mandate-acp-task-waves-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());

    const mcpServer = new MandateMcpServer();
    cleanups.push(() => mcpServer.dispose());

    const codexTarget = mockAcpTarget({ acp: mockAcpConfig({ preset: "codex" }) });
    const recorder = new AgentLlmCallRecorder({
      store,
      provider: codexTarget.providerName,
      model: codexTarget.model,
      baseURL: "",
      apiMode: "acp"
    });

    interface FakeScriptCtx {
      invoke: (toolName: string, args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
      emit: (update: Record<string, unknown>) => void;
      emitPermissionRejection: (label: string) => void;
      advanceClock: (ms: number) => void;
      cancelCount: () => number;
    }

    const runScript = async (opts: {
      runId: string;
      tools: {
        definitions: ReturnType<ToolRegistry["definitions"]["slice"]>;
        dispatcher: ToolDispatcher;
        maxSteps?: number;
        maxToolCalls?: number;
        allowOnStepLimit?: (call: { toolCallId: string; toolName: string; args: unknown }) => boolean;
        beforeToolCall?: (call: { toolCallId: string; toolName: string; args: unknown }) => string | null;
        isComplete?: () => boolean;
        onToolExecuted?: (event: { call: { toolName: string }; step: number }) => void;
      };
      failOnCutOff?: boolean;
      idleTimeoutMs?: number;
      cancelGraceMs?: number;
      waveCoalesceMs?: number;
      signal?: AbortSignal;
      script: (ctx: FakeScriptCtx) => Promise<{ stopReason: string }>;
    }) => {
      let clock = 1_000;
      let invokeFn!: FakeScriptCtx["invoke"];
      let sessionCb: ((update: Record<string, unknown>) => void) | null = null;
      let permCb: ((label: string) => void) | null = null;
      let cancels = 0;

      const fakeClientManager = {
        ensureProcess: async () => ({
          config: codexTarget.acp,
          initResult: { agentCapabilities: {} },
          closed: false
        }),
        beginTurn() {},
        endTurn() {},
        terminateThread() {},
        terminateProcess() {},
        releaseSession() {},
        cancel: async () => {
          cancels++;
        },
        createSession: async (
          _m: unknown,
          sessionOpts: { invokeTool?: FakeScriptCtx["invoke"] }
        ) => {
          invokeFn = sessionOpts.invokeTool!;
          return {
            sessionId: `sess_${opts.runId}`,
            configOptions: [],
            availableModelIds: [],
            currentModelId: null,
            systemPromptApplied: true
          };
        },
        applyModelAndEffort: async () => ({ modelId: codexTarget.model, thoughtLevel: null }),
        subscribeSession: (_m: unknown, _s: string, cb: (update: Record<string, unknown>) => void) => {
          sessionCb = cb;
          return () => {
            sessionCb = null;
          };
        },
        subscribePermissionRejection: (_m: unknown, _s: string, cb: (label: string) => void) => {
          permCb = cb;
          return () => {
            permCb = null;
          };
        },
        prompt: async () =>
          await opts.script({
            invoke: (toolName, args) => invokeFn(toolName, args),
            emit: (update) => sessionCb?.(update),
            emitPermissionRejection: (label) => permCb?.(label),
            advanceClock: (ms) => {
              clock += ms;
            },
            cancelCount: () => cancels
          })
      } as unknown as AcpClientManager;

      const runner = new AcpTaskRunner({
        clientManager: fakeClientManager,
        mcpServer,
        cancelGraceMs: opts.cancelGraceMs ?? 25,
        waveCoalesceMs: opts.waveCoalesceMs ?? 150,
        now: () => clock
      });

      const outcome = await runner.run({
        runId: opts.runId,
        target: codexTarget,
        cwd: dir,
        system: "sys",
        prompt: "go",
        purpose: "memory_dream",
        scopeType: "memory",
        scopeId: "global",
        failOnCutOff: opts.failOnCutOff,
        idleTimeoutMs: opts.idleTimeoutMs,
        signal: opts.signal,
        tools: {
          definitions: opts.tools.definitions,
          dispatcher: opts.tools.dispatcher,
          toolScope: { kind: "manager", managerDir: dir, projectWorkingDirs: [] },
          maxSteps: opts.tools.maxSteps,
          maxToolCalls: opts.tools.maxToolCalls,
          allowOnStepLimit: opts.tools.allowOnStepLimit,
          beforeToolCall: opts.tools.beforeToolCall,
          isComplete: opts.tools.isComplete,
          onToolExecuted: opts.tools.onToolExecuted
        },
        recorder
      });
      return { outcome, cancels };
    };

    const makeTools = (opts?: { onFinish?: () => void; slowMs?: number }) => {
      const registry = new ToolRegistry();
      let reads = 0;
      let finished = false;
      registry.register({
        name: "read_item",
        description: "Read an item",
        parameters: z.object({ id: z.string() }),
        handler: async ({ id }) => {
          reads++;
          if (opts?.slowMs) await new Promise((r) => setTimeout(r, opts.slowMs));
          return `item:${id}`;
        }
      });
      registry.register({
        name: "finish_task",
        description: "Finish the task",
        parameters: z.object({ summary: z.string() }),
        handler: async ({ summary }) => {
          finished = true;
          opts?.onFinish?.();
          return `finished:${summary}`;
        }
      });
      return {
        registry,
        dispatcher: new ToolDispatcher(registry),
        reads: () => reads,
        isFinished: () => finished
      };
    };

    // 1. Parallel concurrent calls, coalesced sequential calls, elapsed gap, and model-activity boundaries.
    const t1 = makeTools();
    const recordedSteps: Array<{ name: string; step: number }> = [];
    const r1 = await runScript({
      runId: "wave_counting",
      tools: {
        definitions: t1.registry.definitions,
        dispatcher: t1.dispatcher,
        maxSteps: 3,
        onToolExecuted: (ev) => recordedSteps.push({ name: ev.call.toolName, step: ev.step })
      },
      script: async ({ invoke, emit, advanceClock }) => {
        // Wave 1: 3 concurrent calls + 1 sequential call within waveCoalesceMs (150ms).
        await Promise.all([
          invoke("read_item", { id: "a" }),
          invoke("read_item", { id: "b" }),
          invoke("read_item", { id: "c" })
        ]);
        advanceClock(50);
        await invoke("read_item", { id: "d" });

        // Wave 2: separated by >= waveCoalesceMs (no model activity required).
        advanceClock(200);
        await invoke("read_item", { id: "e" });

        // Wave 3: separated by idle model activity even with 0ms clock advance.
        emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
        await invoke("read_item", { id: "f" });

        return { stopReason: "end_turn" };
      }
    });
    expect(r1.outcome.stepCount).toBe(3);
    expect(r1.outcome.toolSteps).toBe(6);
    expect(t1.reads()).toBe(6);
    expect(recordedSteps.map((s) => s.step)).toEqual([1, 1, 1, 1, 2, 3]);

    // 2. Model activity arriving while a tool is still in-flight does not split the active wave.
    const t2 = makeTools({ slowMs: 15 });
    const steps2: number[] = [];
    const r2 = await runScript({
      runId: "wave_inflight_activity",
      tools: {
        definitions: t2.registry.definitions,
        dispatcher: t2.dispatcher,
        maxSteps: 2,
        onToolExecuted: (ev) => steps2.push(ev.step)
      },
      script: async ({ invoke, emit }) => {
        const p1 = invoke("read_item", { id: "slow" });
        // Emit usage/thought while p1 is still running; second call starts concurrently.
        emit({ sessionUpdate: "usage_update", used: 1200 });
        emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "mid-wave" } });
        const p2 = invoke("read_item", { id: "peer" });
        await Promise.all([p1, p2]);
        return { stopReason: "end_turn" };
      }
    });
    expect(r2.outcome.stepCount).toBe(1);
    expect(r2.outcome.toolSteps).toBe(2);
    expect(steps2).toEqual([1, 1]);

    // 3. Soft turn limit nudges on first over-limit non-finish tool and lets allowOnStepLimit finish succeed.
    const t3 = makeTools();
    let softRejectError: boolean | undefined;
    let softNudgeText = "";
    let softFinishError: boolean | undefined;
    const r3 = await runScript({
      runId: "soft_limit_finish",
      tools: {
        definitions: t3.registry.definitions,
        dispatcher: t3.dispatcher,
        maxSteps: 2,
        allowOnStepLimit: (c) => c.toolName === "finish_task",
        isComplete: t3.isFinished
      },
      script: async ({ invoke, emit }) => {
        // Wave 1 (2 calls) + Wave 2 (2 calls) -> 4 calls, 2 steps.
        await Promise.all([invoke("read_item", { id: "1" }), invoke("read_item", { id: "2" })]);
        emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "turn 2" } });
        await Promise.all([invoke("read_item", { id: "3" }), invoke("read_item", { id: "4" })]);
        // Wave 3 (over soft limit): non-finish call is rejected with finish nudge, no cancel yet.
        emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "turn 3" } });
        const rejected = await invoke("read_item", { id: "5" });
        softRejectError = rejected.isError;
        softNudgeText = rejected.content[0]?.text ?? "";
        // Wave 4: model heeds nudge and calls finish_task -> succeeds.
        emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "turn 4" } });
        const done = await invoke("finish_task", { summary: "all good" });
        softFinishError = done.isError;
        return { stopReason: "end_turn" };
      }
    });
    expect(softRejectError).toBe(true);
    expect(softNudgeText).toContain("call your finish tool now");
    expect(softFinishError).toBeFalsy();
    expect(r3.outcome.stepLimitHit).toBe(false);
    expect(r3.outcome.stopReason).toBe("end_turn");
    expect(t3.isFinished()).toBe(true);

    // 4. Ignoring the soft nudge on a subsequent turn cancels and latches cancel against late finish calls.
    const t4 = makeTools();
    let rej1Error: boolean | undefined;
    let cancelsAfterRej1 = -1;
    let rej2Error: boolean | undefined;
    let cancelsAfterRej2 = -1;
    let lateFinishError: boolean | undefined;
    const r4 = await runScript({
      runId: "soft_limit_cancel_latch",
      tools: {
        definitions: t4.registry.definitions,
        dispatcher: t4.dispatcher,
        maxSteps: 1,
        allowOnStepLimit: (c) => c.toolName === "finish_task",
        isComplete: t4.isFinished
      },
      script: async ({ invoke, emit, cancelCount }) => {
        await invoke("read_item", { id: "1" });
        // Turn 2: soft reject (no cancel yet).
        emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t2" } });
        const rej1 = await invoke("read_item", { id: "2" });
        rej1Error = rej1.isError;
        cancelsAfterRej1 = cancelCount();
        // Turn 3: disobeys again -> cancels and latches.
        emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t3" } });
        const rej2 = await invoke("read_item", { id: "3" });
        rej2Error = rej2.isError;
        cancelsAfterRej2 = cancelCount();
        // Late finish_task during cancel grace is also rejected because cancel is latched.
        const lateFinish = await invoke("finish_task", { summary: "too late" });
        lateFinishError = lateFinish.isError;
        return { stopReason: "cancelled" };
      }
    });
    expect(rej1Error).toBe(true);
    expect(cancelsAfterRej1).toBe(0);
    expect(rej2Error).toBe(true);
    expect(cancelsAfterRej2).toBe(1);
    expect(lateFinishError).toBe(true);
    expect(t4.isFinished()).toBe(false);
    expect(r4.cancels).toBe(1);
    expect(r4.outcome.stepLimitHit).toBe(true);
    expect(r4.outcome.stepLimitKind).toBe("turn");

    // 5. Hard maxToolCalls ceiling rejects even allowOnStepLimit finish tools, cancels, and records acpStepLimitKind.
    const t5 = makeTools();
    let hardRejectError: boolean | undefined;
    let hardRejectMsg = "";
    let hardCancels = -1;
    const r5 = await runScript({
      runId: "hard_tool_call_cap",
      tools: {
        definitions: t5.registry.definitions,
        dispatcher: t5.dispatcher,
        maxSteps: 10,
        maxToolCalls: 3,
        allowOnStepLimit: (c) => c.toolName === "finish_task",
        isComplete: t5.isFinished
      },
      script: async ({ invoke, cancelCount }) => {
        // 3 calls in wave 1 hit maxToolCalls=3 while turnSteps is still 1 (< maxSteps=10).
        await Promise.all([
          invoke("read_item", { id: "1" }),
          invoke("read_item", { id: "2" }),
          invoke("read_item", { id: "3" })
        ]);
        const blockedFinish = await invoke("finish_task", { summary: "over hard cap" });
        hardRejectError = blockedFinish.isError;
        hardRejectMsg = blockedFinish.content[0]?.text ?? "";
        hardCancels = cancelCount();
        throw new Error("CLI disconnected during cancel");
      }
    });
    expect(hardRejectError).toBe(true);
    expect(hardRejectMsg).toContain("Tool call limit (3) reached");
    expect(hardCancels).toBe(1);
    expect(t5.isFinished()).toBe(false);
    expect(r5.outcome.stepLimitHit).toBe(true);
    expect(r5.outcome.stepLimitKind).toBe("tool_call");
    expect(r5.outcome.toolSteps).toBe(3);
    const hardRow = store.db
      .query("SELECT status, metadata_json FROM llm_calls WHERE id = ?")
      .get(r5.outcome.callId!) as { status: string; metadata_json: string };
    expect(hardRow.status).toBe("succeeded");
    expect(JSON.parse(hardRow.metadata_json).acpStepLimitKind).toBe("tool_call");

    // 6. beforeToolCall rejections count toward maxToolCalls, and built-in rejection recovery stops once hard cap is reached.
    const t6 = makeTools();
    let promptAttempts6 = 0;
    const r6 = await runScript({
      runId: "hard_cap_before_tool_and_no_recovery",
      tools: {
        definitions: t6.registry.definitions,
        dispatcher: t6.dispatcher,
        maxSteps: 10,
        maxToolCalls: 2,
        beforeToolCall: () => "blocked by policy"
      },
      script: async ({ invoke, emitPermissionRejection }) => {
        promptAttempts6++;
        await invoke("read_item", { id: "1" });
        await invoke("read_item", { id: "2" });
        // Emit a built-in permission rejection with no subsequent progress; recovery must be skipped at hard cap.
        emitPermissionRejection("Bash");
        return { stopReason: "end_turn" };
      }
    });
    expect(promptAttempts6).toBe(1);
    expect(r6.outcome.stepLimitHit).toBe(true);
    expect(r6.outcome.stepLimitKind).toBe("tool_call");
    expect(r6.outcome.toolSteps).toBe(2);

    // 7. Provider failures and watchdog timeouts during post-soft-limit finish turn propagate honestly (not masked as step_limit).
    const t7 = makeTools();
    await expect(
      runScript({
        runId: "soft_limit_provider_error",
        tools: {
          definitions: t7.registry.definitions,
          dispatcher: t7.dispatcher,
          maxSteps: 1,
          allowOnStepLimit: (c) => c.toolName === "finish_task",
          isComplete: t7.isFinished
        },
        script: async ({ invoke, emit }) => {
          await invoke("read_item", { id: "1" });
          emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t2" } });
          await invoke("read_item", { id: "2" }); // soft nudge only; cancel not requested yet
          throw Object.assign(new Error("rate limited"), { status: 429 });
        }
      })
    ).rejects.toThrow("rate limited");

    // 8. Explicit max_tokens (failOnCutOff) and refusal still throw even after soft step limit was exceeded.
    const t8 = makeTools();
    await expect(
      runScript({
        runId: "soft_limit_max_tokens",
        failOnCutOff: true,
        tools: {
          definitions: t8.registry.definitions,
          dispatcher: t8.dispatcher,
          maxSteps: 1,
          allowOnStepLimit: (c) => c.toolName === "finish_task",
          isComplete: t8.isFinished
        },
        script: async ({ invoke, emit }) => {
          await invoke("read_item", { id: "1" });
          emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t2" } });
          await invoke("read_item", { id: "2" });
          return { stopReason: "max_tokens" };
        }
      })
    ).rejects.toThrow("output token limit");

    await expect(
      runScript({
        runId: "soft_limit_refusal",
        tools: {
          definitions: t8.registry.definitions,
          dispatcher: t8.dispatcher,
          maxSteps: 1,
          allowOnStepLimit: (c) => c.toolName === "finish_task",
          isComplete: t8.isFinished
        },
        script: async ({ invoke, emit }) => {
          await invoke("read_item", { id: "1" });
          emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t2" } });
          await invoke("read_item", { id: "2" });
          return { stopReason: "refusal" };
        }
      })
    ).rejects.toThrow("refusal");
  });
});
