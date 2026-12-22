import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { MandateStore } from "../src/server/app/store.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import { isToolImageResultContent } from "../src/server/modules/agent/wake-message-adapter.js";
import {
  AcpTaskRunner,
  type AcpBackgroundCandidate,
  type AcpTaskRunInput,
  type AcpTaskRunOutcome
} from "../src/server/modules/acp/acp-task-runner.js";
import type { AcpClientManager } from "../src/server/modules/acp/acp-client-manager.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import { OUTPUT_LIMIT_FAILURE } from "../src/server/modules/llm/output-limit-failure.js";
import { ACP_STREAM_IDLE_TIMEOUT_MS } from "../src/server/modules/llm/timeouts.js";
import { extractFromWindow } from "../src/server/modules/memory/extraction.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { MemoryDreamer } from "../src/server/modules/memory/dream.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { LearnedSkillStore } from "../src/server/modules/skills/learned-skill-store.js";
import { REVIEW_FAILURES, runReview } from "../src/server/modules/skills/skill-review-run.js";
import { buildTidyTools, type TidyState } from "../src/server/modules/skills/skill-tidy-tools.js";
import { loadConfig } from "../src/server/config.js";
import { createAgentModelRouter, threadRouteSources } from "../src/server/runtime/agent-model-router.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { runnableRouteSteps } from "../src/server/runtime/agent-provider-config.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { configJson } from "./helpers/config-file.js";
import { tempDir } from "./helpers/temp.js";
import { stub } from "./helpers/typed.js";

/** Minimal valid 1x1 PNG for image-capability tests (no external binaries). */
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
);

interface FakeAcpScript {
  usageUsed?: number;
  toolCalls?: Array<{ name: string; args?: Record<string, unknown> }>;
  reply?: string;
  stopReason?: string;
  error?: Error;
  onRun?: (input: AcpTaskRunInput, toolOutcomes: Array<{ name: string; result?: unknown; isError?: boolean; error?: string }>) => void;
}

/**
 * In-process AcpTaskRunner double that exercises the exact runner contract
 * (beforeToolCall, maxSteps, dispatcher, spoolResults, onUsage, onToolExecuted,
 * failOnCutOff, and AgentLlmCallRecorder) without spawning external processes.
 */
function makeFakeAcpCandidate(input: {
  store: MandateStore;
  providerName?: string;
  model?: string;
  supportsImageInput?: boolean;
  supportsToolResultImages?: boolean;
  script: FakeAcpScript;
}): AcpBackgroundCandidate {
  const providerName = input.providerName ?? "mockacp";
  const model = input.model ?? "mock-pro";
  const target: ResolvedProviderConfig = {
    provider: "acp",
    providerType: "acp",
    providerName,
    model,
    modelRef: `${providerName}/${model}`,
    apiKey: "",
    baseURL: "",
    organizationId: "",
    serviceTier: "",
    reasoningEffort: "medium",
    acp: {
      preset: "custom",
      command: "mock-acp",
      args: []
    }
  };
  const recorder = new AgentLlmCallRecorder({
    store: input.store,
    provider: "acp",
    providerType: "acp",
    providerId: providerName,
    providerName,
    model,
    baseURL: "",
    apiMode: "acp"
  });

  const runner = {
    async run(runInput: AcpTaskRunInput): Promise<AcpTaskRunOutcome> {
      const startedAt = Date.now();
      const callId = runInput.recorder.startCall({
        purpose: runInput.purpose,
        scopeType: runInput.scopeType,
        scopeId: runInput.scopeId,
        metadata: { ...(runInput.metadata ?? {}), acpProvider: runInput.target.providerName }
      });
      const toolOutcomes: Array<{ name: string; result?: unknown; isError?: boolean; error?: string }> = [];
      let toolSteps = 0;
      let stepLimitRejected = false;
      try {
        if (typeof input.script.usageUsed === "number") {
          runInput.onUsage?.(input.script.usageUsed);
        }
        if (input.script.toolCalls && runInput.tools) {
          for (let i = 0; i < input.script.toolCalls.length; i++) {
            const spec = input.script.toolCalls[i]!;
            const call = { toolCallId: `tc_acp_${i}`, toolName: spec.name, args: spec.args ?? {} };
            if (
              runInput.tools.maxSteps !== undefined &&
              toolSteps >= runInput.tools.maxSteps &&
              !runInput.tools.allowOnStepLimit?.(call)
            ) {
              stepLimitRejected = true;
              const msg = `Tool step limit (${runInput.tools.maxSteps}) reached. Finish now.`;
              toolOutcomes.push({ name: spec.name, isError: true, error: msg });
              runInput.tools.onToolExecuted?.({ call, step: i + 1, outcome: { isError: true, error: msg } });
              continue;
            }
            const heldReason = runInput.tools.beforeToolCall?.(call) ?? null;
            toolSteps++;
            if (heldReason !== null) {
              toolOutcomes.push({ name: spec.name, isError: true, error: heldReason });
              runInput.tools.onToolExecuted?.({ call, step: i + 1, outcome: { isError: true, error: heldReason } });
              continue;
            }
            const dispatched = await runInput.tools.dispatcher.dispatch(call, {
              threadId: runInput.runId,
              wakeId: runInput.runId,
              scope: runInput.tools.toolScope,
              ...(runInput.tools.spoolResults !== undefined ? { spoolResults: runInput.tools.spoolResults } : {})
            });
            toolOutcomes.push({ name: spec.name, ...dispatched });
            runInput.tools.onToolExecuted?.({
              call,
              step: i + 1,
              outcome: dispatched.isError
                ? { isError: true, error: dispatched.error }
                : { result: dispatched.result }
            });
          }
        }
        input.script.onRun?.(runInput, toolOutcomes);
        if (input.script.error) {
          throw input.script.error;
        }
        const stopReason = input.script.stopReason ?? "end_turn";
        const cutOff = stopReason === "max_tokens";
        if (cutOff && runInput.failOnCutOff) {
          throw Object.assign(new Error(OUTPUT_LIMIT_FAILURE), { acpStopReason: stopReason });
        }
        if (stopReason !== "end_turn" && !cutOff) {
          throw Object.assign(new Error(`ACP task (${runInput.purpose}) stopped with ${stopReason}`), {
            acpStopReason: stopReason
          });
        }
        const latencyMs = Date.now() - startedAt;
        runInput.recorder.finishCall(callId, {
          status: "succeeded",
          result: { finishReason: cutOff ? "length" : stopReason },
          metadata: runInput.metadata,
          latencyMs
        });
        const stepLimitHit =
          stepLimitRejected ||
          (runInput.tools?.maxSteps !== undefined && toolSteps >= runInput.tools.maxSteps);
        return {
          text: input.script.reply ?? "",
          cutOff,
          stopReason,
          contextTokens: input.script.usageUsed ?? 500,
          stepCount: Math.max(1, toolSteps),
          toolSteps,
          stepLimitHit,
          callId,
          latencyMs
        };
      } catch (err) {
        runInput.recorder.finishCall(callId, {
          status: "failed",
          error: err,
          metadata: runInput.metadata,
          latencyMs: Date.now() - startedAt
        });
        throw err;
      }
    }
  };

  return {
    kind: "acp",
    provider: "acp",
    modelName: model,
    target,
    runner,
    recorder,
    ...(input.supportsImageInput !== undefined ? { supportsImageInput: input.supportsImageInput } : {}),
    ...(input.supportsToolResultImages !== undefined
      ? { supportsToolResultImages: input.supportsToolResultImages }
      : {})
  };
}

const said = (text: string) =>
  stub<AgentMessage>({
    id: `msg_${text.length}`,
    threadId: "thr_extract",
    role: "user",
    source: "user",
    seq: 1,
    createdAt: "2026-10-07T00:00:00.000Z",
    content: { type: "text", text }
  });

describe("ACP background jobs: extraction, dream, skillReview, and skillTidy", () => {
  test("memory extraction runs on pure ACP, persists entries, and merges outcome metadata onto llm_calls", async () => {
    const env = freshStoresEnv("acp-extract-");
    const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
    const records = new WorkerRecordStore(env.store.db);

    const candidate = makeFakeAcpCandidate({
      store: env.store,
      script: {
        reply: JSON.stringify({
          entries: [
            {
              type: "preference",
              scope: "user",
              content: "Always keep pull requests under 400 lines.",
              userQuote: "Always keep pull requests under 400 lines."
            }
          ]
        })
      }
    });

    const result = await extractFromWindow({
      memory,
      records,
      candidates: [candidate],
      repeatCheck: [],
      trigger: "compression",
      threadId: "thr_extract",
      messages: [said("Always keep pull requests under 400 lines.")],
      projects: [],
      worker: null,
      budgetTokens: 50_000
    });

    expect(result).toEqual({
      processed: true,
      created: 1,
      rejected: 0,
      repeats: 0,
      updated: 0,
      taskRecord: null
    });
    expect(memory.listAvailable({ scope: "user", projectId: null }).map((e) => e.content)).toEqual([
      "Always keep pull requests under 400 lines."
    ]);

    const callRow = env.store.db
      .query("SELECT purpose, api_mode, status, provider, model, metadata_json FROM llm_calls WHERE purpose = 'memory_extraction'")
      .get() as {
      purpose: string;
      api_mode: string;
      status: string;
      provider: string;
      model: string;
      metadata_json: string;
    };
    expect(callRow.api_mode).toBe("acp");
    expect(callRow.status).toBe("succeeded");
    expect(callRow.provider).toBe("acp");
    expect(callRow.model).toBe("mock-pro");
    expect(JSON.parse(callRow.metadata_json).outcome).toEqual({
      created: 1,
      updated: 0,
      repeats: 0,
      rejected: 0
    });
  });

  test("memory extraction skips paused ACP primary and uses native fallback", async () => {
    const env = freshStoresEnv("acp-extract-pause-");
    const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
    const records = new WorkerRecordStore(env.store.db);

    const acpCandidate = makeFakeAcpCandidate({
      store: env.store,
      script: { error: new Error("should not be called while paused") }
    });
    const modelPauses = new ModelPauses();
    const ref = acpCandidate.recorder.modelRef()!;
    const err = Object.assign(new Error("503 service unavailable"), { statusCode: 503 });
    for (let i = 0; i < 3; i++) {
      const token = modelPauses.begin(ref);
      modelPauses.end(ref, token, { error: err });
    }
    expect(modelPauses.blockedUntil(ref)).not.toBeNull();

    const nativeModel = createMockLLM([
      {
        text: JSON.stringify({
          entries: [{ type: "knowledge", scope: "user", content: "Pause fallback worked." }]
        })
      }
    ]);

    const result = await extractFromWindow({
      memory,
      records,
      modelPauses,
      candidates: [
        acpCandidate,
        { model: nativeModel, provider: "openai", supportsReasoning: undefined }
      ],
      repeatCheck: [],
      trigger: "compression",
      threadId: "thr_extract_pause",
      messages: [said("Pause fallback worked.")],
      projects: [],
      worker: null,
      budgetTokens: 50_000
    });

    expect(result.processed).toBe(true);
    expect(result.created).toBe(1);
    const acpCalls = env.store.db
      .query("SELECT COUNT(*) as n FROM llm_calls WHERE api_mode = 'acp'")
      .get() as { n: number };
    expect(acpCalls.n).toBe(0);
  });

  test("memory dream executes tools over ACP, logs steps, writes brief, and enforces roomUsedUp gate", async () => {
    const env = freshStoresEnv("acp-dream-");
    const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
    const records = new WorkerRecordStore(env.store.db);

    const entry = await memory.remember({
      scope: "user",
      projectId: null,
      workerId: null,
      type: "knowledge",
      source: "extraction",
      userQuote: null,
      content: "Legacy deploy note.",
      sourceThreadId: null,
      sourceMessageId: null
    });

    // usageUsed (190_000) exceeds dreamRoomTokens(200_000) = 170_000, so
    // list_entries is rejected with ROOM_USED_UP while write_brief is allowed.
    let observedDreamIdleTimeoutMs: number | undefined;
    let observedDreamListDescription: string | undefined;
    let observedDreamAllowWriteBrief: boolean | undefined;
    let observedDreamAllowListEntries: boolean | undefined;
    const candidate = makeFakeAcpCandidate({
      store: env.store,
      script: {
        usageUsed: 190_000,
        toolCalls: [
          { name: "list_entries", args: {} },
          {
            name: "write_brief",
            args: {
              content: "## User Brief\n- Legacy deploy note kept.",
              summary: "Wrote initial brief"
            }
          }
        ],
        reply: "Brief completed.",
        onRun: (runInput) => {
          observedDreamIdleTimeoutMs = runInput.idleTimeoutMs;
          observedDreamListDescription = runInput.tools?.definitions.find((d) => d.name === "list_entries")?.description;
          observedDreamAllowWriteBrief = runInput.tools?.allowOnStepLimit?.({
            toolCallId: "tc_check_wb",
            toolName: "write_brief",
            args: {}
          });
          observedDreamAllowListEntries = runInput.tools?.allowOnStepLimit?.({
            toolCallId: "tc_check_le",
            toolName: "list_entries",
            args: {}
          });
        }
      }
    });

    const dreamer = new MemoryDreamer({
      db: env.store.db,
      memory,
      records,
      agentStore: env.agentStore,
      projectsStore: env.projects,
      candidates: [candidate],
      contextLimitTokens: 200_000,
      maxSteps: 10
    });

    const runResult = await dreamer.run("manual", { kind: "user" });
    expect(runResult.status).toBe("succeeded");
    expect(observedDreamIdleTimeoutMs).toBe(ACP_STREAM_IDLE_TIMEOUT_MS);
    expect(observedDreamListDescription).toContain("opening message");
    expect(observedDreamAllowWriteBrief).toBe(true);
    expect(observedDreamAllowListEntries).toBe(false);
    expect(memory.getBrief("user", null)?.content).toBe("## User Brief\n- Legacy deploy note kept.");
    expect(await memory.get(entry.id)).not.toBeNull();

    const dreamRow = env.store.db
      .query("SELECT status, provider, model, metadata_json FROM memory_dream_runs WHERE id = ?")
      .get(runResult.runId) as {
      status: string;
      provider: string;
      model: string;
      metadata_json: string;
    };
    expect(dreamRow.status).toBe("succeeded");
    expect(dreamRow.provider).toBe("acp");
    expect(dreamRow.model).toBe("mock-pro");
    const meta = JSON.parse(dreamRow.metadata_json) as {
      steps: Array<{ step: number; tools: Array<{ name: string; error?: boolean }> }>;
    };
    expect(meta.steps.length).toBe(2);
    expect(meta.steps[0]!.tools[0]!.name).toBe("list_entries");
    expect(meta.steps[0]!.tools[0]!.error).toBe(true);
    expect(meta.steps[1]!.tools[0]!.name).toBe("write_brief");
    expect(meta.steps[1]!.tools[0]!.error).toBeUndefined();
  });

  test("memory dream enforces the active ACP candidate's image capabilities on fallback from a vision primary", async () => {
    const env = freshStoresEnv("acp-dream-img-");
    const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
    const records = new WorkerRecordStore(env.store.db);
    const dir = tempDir("acp-dream-img-dir-");
    const pngPath = path.join(dir, "diagram.png");
    fs.writeFileSync(pngPath, TINY_PNG);

    await memory.remember({
      scope: "user",
      projectId: null,
      workerId: null,
      type: "knowledge",
      source: "extraction",
      userQuote: null,
      content: "Check diagram.png for layout notes.",
      sourceThreadId: null,
      sourceMessageId: null
    });

    const failingVisionNative = createMockLLM([{ error: new Error("The operation timed out.") }]);
    let observedReadOutcome: { result?: unknown; isError?: boolean; error?: string } | null = null;
    const textOnlyAcpFallback = makeFakeAcpCandidate({
      store: env.store,
      supportsImageInput: false,
      supportsToolResultImages: false,
      script: {
        toolCalls: [
          { name: "read", args: { path: pngPath } },
          {
            name: "write_brief",
            args: { content: "## Brief\n- Diagram skipped on text-only ACP.", summary: "done" }
          }
        ],
        onRun: (_input, outcomes) => {
          observedReadOutcome = outcomes[0] ?? null;
        }
      }
    });

    const dreamer = new MemoryDreamer({
      db: env.store.db,
      memory,
      records,
      agentStore: env.agentStore,
      projectsStore: env.projects,
      candidates: [
        {
          model: failingVisionNative,
          provider: "openai",
          modelName: "gpt-5.5",
          supportsImageInput: true,
          supportsToolResultImages: true
        },
        textOnlyAcpFallback
      ],
      contextLimitTokens: 200_000,
      maxSteps: 5
    });

    const result = await dreamer.run("manual", { kind: "user" });
    expect(result.status).toBe("succeeded");
    expect(observedReadOutcome).not.toBeNull();
    expect(isToolImageResultContent(observedReadOutcome!.result)).toBe(false);
    expect(observedReadOutcome!.isError).toBe(true);
    expect(observedReadOutcome!.error).toContain("does not support image input");
  });

  test("skillReview handles cut-off/refusal guards, read-only native->ACP fallback, post-mutation guard, image filtering, and step limit", async () => {
    const env = freshStoresEnv("acp-review-guards-");

    // 1. max_tokens cut-off ends review without calling native fallback.
    let nativeCalledOnCutOff = false;
    const cutOffAcp = makeFakeAcpCandidate({
      store: env.store,
      script: { reply: "partial", stopReason: "max_tokens" }
    });
    const trackedNative = new Proxy(createMockLLM([{ text: "should not run" }]), {
      get(target, prop, receiver) {
        if (prop === "doStream") nativeCalledOnCutOff = true;
        return Reflect.get(target, prop, receiver);
      }
    });
    const cutEnd = await runReview({
      runId: "rev_cut_1",
      threadId: "thr_rev_1",
      candidates: [cutOffAcp, { model: trackedNative, provider: "openai", modelName: "gpt-5.5" }],
      system: "Review skills.",
      opening: "Check transcript.",
      tools: [],
      state: { finished: null }
    });
    expect(cutEnd).toEqual({ ok: false, error: OUTPUT_LIMIT_FAILURE });
    expect(nativeCalledOnCutOff).toBe(false);

    // 2. refusal stopReason ends review with REVIEW_FAILURES.filtered and no fallback.
    let nativeCalledOnRefusal = false;
    const refusalAcp = makeFakeAcpCandidate({
      store: env.store,
      script: { reply: "refused", stopReason: "refusal" }
    });
    const trackedNative2 = new Proxy(createMockLLM([{ text: "should not run" }]), {
      get(target, prop, receiver) {
        if (prop === "doStream") nativeCalledOnRefusal = true;
        return Reflect.get(target, prop, receiver);
      }
    });
    const refEnd = await runReview({
      runId: "rev_ref_1",
      threadId: "thr_rev_1",
      candidates: [refusalAcp, { model: trackedNative2, provider: "openai", modelName: "gpt-5.5" }],
      system: "Review skills.",
      opening: "Check transcript.",
      tools: [],
      state: { finished: null }
    });
    expect(refEnd).toEqual({ ok: false, error: REVIEW_FAILURES.filtered });
    expect(nativeCalledOnRefusal).toBe(false);

    // 3a. Native completes a read-only step then fails -> ACP fallback takes over and succeeds.
    const nativeReadThenFail = createMockLLM([
      {
        toolCalls: [{ toolCallId: "tc_probe", toolName: "noop_read", args: {} }],
        finishReason: "tool-calls"
      },
      { error: new Error("The operation timed out.") }
    ]);
    const acpFallbackAfterRead = makeFakeAcpCandidate({
      store: env.store,
      script: { reply: "ACP completed review after native read-only step." }
    });
    const nativeToAcpEnd = await runReview({
      runId: "rev_n2a_1",
      threadId: "thr_rev_1",
      candidates: [
        { model: nativeReadThenFail, provider: "openai", modelName: "gpt-5.5" },
        acpFallbackAfterRead
      ],
      system: "Review skills.",
      opening: "Check transcript.",
      tools: [
        {
          name: "noop_read",
          description: "Read-only probe",
          parameters: z.object({}),
          handler: async () => ({ ok: true })
        }
      ],
      state: { finished: null }
    });
    expect(nativeToAcpEnd).toEqual({ ok: true, reason: "ACP completed review after native read-only step." });

    // 3b. Vision primary fails -> text-only ACP fallback omits ToolImageResultContent returned by pre-built read tool.
    let observedImageToolResult: unknown = null;
    const textOnlyReviewAcp = makeFakeAcpCandidate({
      store: env.store,
      supportsImageInput: false,
      supportsToolResultImages: false,
      script: {
        toolCalls: [{ name: "read", args: {} }],
        reply: "Finished without image.",
        onRun: (_runInput, outcomes) => {
          observedImageToolResult = outcomes[0]?.result;
        }
      }
    });
    const imgEnd = await runReview({
      runId: "rev_img_1",
      threadId: "thr_rev_1",
      candidates: [
        {
          model: createMockLLM([{ error: new Error("The operation timed out.") }]),
          provider: "openai",
          modelName: "gpt-5.5",
          supportsImageInput: true,
          supportsToolResultImages: true
        },
        textOnlyReviewAcp
      ],
      system: "Review skills.",
      opening: "Check screenshot.",
      tools: [
        {
          name: "read",
          description: "Returns a tool image result",
          parameters: z.object({}),
          handler: async () => ({
            type: "view_image_result" as const,
            message: "Viewed image: screen.png",
            image: {
              type: "image" as const,
              id: "img_1",
              name: "screen.png",
              displayPath: "screen.png",
              data: TINY_PNG.toString("base64"),
              mediaType: "image/png",
              sizeBytes: TINY_PNG.length
            }
          })
        }
      ],
      state: { finished: null }
    });
    expect(imgEnd).toEqual({ ok: true, reason: "Finished without image." });
    expect(isToolImageResultContent(observedImageToolResult)).toBe(false);
    expect(String(observedImageToolResult)).toContain("Image omitted");

    // 3c. Failure AFTER a mutating `skill` call must NOT fall back to native.
    const skillsForMut = new LearnedSkillStore(env.store.db, () => new Set());
    const seeded = skillsForMut.create({
      name: "post-mut-skill",
      description: "Skill for post-mutation guard test",
      body: "# Post Mut\n1. Step one.",
      where: { scope: "user" },
      by: "review",
      reason: "seed"
    });
    expect(seeded.ok).toBe(true);
    const mutState: TidyState = { readRevisions: new Map(), staged: [], finished: null };
    const mutTools = buildTidyTools(
      { store: skillsForMut, projects: () => [], projectName: () => null, lookupTools: [] },
      mutState
    );
    let nativeCalledAfterMut = false;
    const postMutFailAcp = makeFakeAcpCandidate({
      store: env.store,
      script: {
        toolCalls: [
          { name: "skill", args: { action: "read", name: "post-mut-skill" } },
          {
            name: "skill",
            args: {
              action: "rewrite",
              name: "post-mut-skill",
              revision: 1,
              body: "# Post Mut\n1. Updated step.",
              reason: "partial mutation before crash"
            }
          }
        ],
        error: new Error("disconnect after staging skill change")
      }
    });
    const trackedNative3 = new Proxy(createMockLLM([{ text: "should not run after mutation" }]), {
      get(target, prop, receiver) {
        if (prop === "doStream") nativeCalledAfterMut = true;
        return Reflect.get(target, prop, receiver);
      }
    });
    const postMutEnd = await runReview({
      runId: "rev_postmut_1",
      threadId: "thr_rev_1",
      candidates: [postMutFailAcp, { model: trackedNative3, provider: "openai", modelName: "gpt-5.5" }],
      system: "Tidy skills.",
      opening: "Check post-mut-skill.",
      tools: mutTools,
      state: mutState
    });
    expect(postMutEnd.ok).toBe(false);
    expect(nativeCalledAfterMut).toBe(false);
    expect(mutState.staged.length).toBe(1);

    // 4. Exhausting step limit without finishing fails with REVIEW_FAILURES.steps(2).
    let observedReviewAllowFinish: boolean | undefined;
    let observedReviewAllowNoop: boolean | undefined;
    const stepLimitAcp = makeFakeAcpCandidate({
      store: env.store,
      script: {
        toolCalls: [
          { name: "noop_read", args: {} },
          { name: "noop_read", args: {} },
          { name: "noop_read", args: {} }
        ],
        reply: "ran out of steps",
        onRun: (runInput) => {
          observedReviewAllowFinish = runInput.tools?.allowOnStepLimit?.({
            toolCallId: "tc_check_finish",
            toolName: "finish",
            args: {}
          });
          observedReviewAllowNoop = runInput.tools?.allowOnStepLimit?.({
            toolCallId: "tc_check_noop",
            toolName: "noop_read",
            args: {}
          });
        }
      }
    });
    const stepEnd = await runReview({
      runId: "rev_steps_1",
      threadId: "thr_rev_1",
      candidates: [stepLimitAcp],
      system: "Review skills.",
      opening: "Check transcript.",
      tools: [
        {
          name: "noop_read",
          description: "Read-only probe",
          parameters: z.object({}),
          handler: async () => ({ ok: true })
        }
      ],
      state: { finished: null },
      limits: { steps: 2 }
    });
    expect(stepEnd).toEqual({ ok: false, error: REVIEW_FAILURES.steps(2) });
    expect(observedReviewAllowFinish).toBe(true);
    expect(observedReviewAllowNoop).toBe(false);
  });

  test("modelRouter.memoryExtraction and runnableRouteSteps resolve mixed ACP + native routes in order", () => {
    const dir = tempDir("acp-router-extract-");
    const env = freshStoresEnv("acp-router-extract-store-");
    fs.writeFileSync(
      path.join(dir, "config.json"),
      configJson({
        models: {
          providers: {
            openai: {
              type: "openai",
              apiKey: "sk-test",
              models: [{ id: "gpt-5.5" }]
            },
            mockacp: {
              type: "acp",
              acp: { preset: "custom", command: "mock-acp", args: [] },
              models: [{ id: "mock-pro" }]
            }
          },
          default: { model: "openai/gpt-5.5" }
        },
        agent: {
          personalModel: "mockacp/mock-pro",
          personalModelFallbacks: [{ model: "openai/gpt-5.5" }]
        }
      })
    );
    const config = loadConfig(dir);
    // Simulate an ACP + native fast/dream route.
    const acpStep = config.agent.personal;
    const nativeStep = config.agent.personalFallbacks[0]!;
    config.agent.fast = acpStep;
    config.agent.fastFallbacks = [nativeStep];
    config.agent.dream = acpStep;
    config.agent.dreamFallbacks = [nativeStep];

    expect(runnableRouteSteps(config, "dream").map((s) => `${s.providerType}:${s.model}`)).toEqual([
      "acp:mock-pro",
      "openai:gpt-5.5"
    ]);

    const fakeTaskRunner = {
      async run(): Promise<AcpTaskRunOutcome> {
        throw new Error("not executed");
      }
    };

    const providers = createAgentRuntimeProviders(config);
    const recorders = createAgentRuntimeLlmRecorders({ config, store: env.store });
    const router = createAgentModelRouter({
      config: () => config,
      providers: () => providers,
      recorders: () => recorders,
      store: env.store,
      acpTaskRunner: fakeTaskRunner,
      ...threadRouteSources({
        agentStore: env.agentStore,
        backgroundTasks: new BackgroundTaskStore(env.store.db)
      })
    });

    const extraction = router.memoryExtraction();
    expect(extraction.candidates.length).toBe(2);
    expect(extraction.candidates[0]!.kind).toBe("acp");
    expect(extraction.candidates[0]!.provider).toBe("acp");
    expect(extraction.candidates[1]!.kind).toBeUndefined();
    expect(extraction.candidates[1]!.provider).toBe("openai");
  });

  // Drive the real task runner through the CLI callbacks each scenario controls.
  function taskSessions(store: MandateStore, mcpServer: MandateMcpServer) {
    const target: ResolvedProviderConfig = {
      provider: "acp",
      providerType: "acp",
      providerName: "mockacp",
      model: "gpt-5.5",
      modelRef: "mockacp/gpt-5.5",
      apiKey: "",
      baseURL: "",
      organizationId: "",
      serviceTier: "",
      reasoningEffort: "medium",
      acp: { preset: "codex", command: "never-spawned", args: [] }
    };
    const recorder = new AgentLlmCallRecorder({
      store,
      provider: "acp",
      providerType: "acp",
      providerId: "mockacp",
      providerName: "mockacp",
      model: "gpt-5.5",
      baseURL: "",
      apiMode: "acp"
    });

    type Invoke = (name: string, args: unknown) => Promise<unknown>;
    type Script = (cli: { invoke: Invoke; thought: (text: string) => void; cancelled: () => boolean }) => Promise<{ stopReason: string }>;
    return (sessionId: string, script: Script, cancelGraceMs = 50) => {
      let invoke!: Invoke;
      let emit: ((update: Record<string, unknown>) => void) | null = null;
      const calls = { cancels: 0, forced: false };
      const clientManager = {
        ensureProcess: async () => ({ config: target.acp, initResult: { agentCapabilities: {} }, closed: false }),
        beginTurn() {},
        endTurn() {},
        terminateThread() {},
        terminateProcess: (_m: unknown, opts?: { force?: boolean }) => {
          if (opts?.force) calls.forced = true;
        },
        releaseSession() {},
        cancel: async () => { calls.cancels++; },
        createSession: async (_m: unknown, opts: { invokeTool: Invoke }) => {
          invoke = opts.invokeTool;
          return { sessionId, configOptions: [], availableModelIds: [], currentModelId: null, systemPromptApplied: true };
        },
        applyModelAndEffort: async () => ({}),
        subscribeSession: (_m: unknown, _s: string, cb: NonNullable<typeof emit>) => {
          emit = cb;
          return () => { emit = null; };
        },
        subscribePermissionRejection: () => () => {},
        prompt: () => script({
          invoke,
          thought: (text) => emit?.({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }),
          cancelled: () => calls.cancels > 0
        })
      } as unknown as AcpClientManager;
      const runner = new AcpTaskRunner({ clientManager, mcpServer, cancelGraceMs });
      const candidate: AcpBackgroundCandidate = { kind: "acp", provider: "acp", modelName: target.model, target, runner, recorder };
      return { candidate, calls };
    };
  }

  test("real AcpTaskRunner cancels runaway ACP review on step budget exhaustion (cooperative cancel and forced grace)", async () => {
    const env = freshStoresEnv("acp-step-cancel-");
    const mcpServer = new MandateMcpServer();
    try {
      const session = taskSessions(env.store, mcpServer);
      async function budgetReview(runId: string, candidate: AcpBackgroundCandidate, options: {
        steps?: number;
        withFinish?: boolean;
        withFallback?: boolean;
      } = {}) {
        let dispatched = 0;
        let nativeCalled = false;
        const model = new Proxy(createMockLLM([{ text: "should not fall back" }]), {
          get(t, prop, receiver) {
            if (prop === "doStream") nativeCalled = true;
            return Reflect.get(t, prop, receiver);
          }
        });
        const result = await runReview({
          runId, threadId: "thr_cancel",
          candidates: options.withFallback === false ? [candidate] : [candidate, { model, provider: "openai", modelName: "gpt-5.5" }],
          system: "Review.",
          opening: "Check.",
          state: { finished: null },
          limits: { steps: options.steps ?? 2 },
          tools: [
            {
              name: "read_probe", description: "Read-only probe", parameters: z.object({}),
              handler: async () => { dispatched++; return "ok"; }
            },
            ...(options.withFinish ? [{
              name: "finish", description: "Finish review", parameters: z.object({ reason: z.string() }),
              handler: async () => "done"
            }] : [])
          ]
        });
        if (options.withFallback !== false) expect(nativeCalled).toBe(false);
        return { result, dispatched };
      }

      // Two turns execute, one gets a chance to finish, then cancellation is mandatory.
      let attempted = 0;
      const cooperative = session("sess_coop", async ({ invoke, thought, cancelled }) => {
        for (let i = 1; i <= 20; i++) {
          thought(`turn ${i}`);
          await invoke("read_probe", {});
          attempted++;
          if (cancelled()) return { stopReason: "cancelled" };
        }
        return { stopReason: "end_turn" };
      });
      const coop = await budgetReview("rev_cancel_coop", cooperative.candidate);
      expect(coop.result).toEqual({ ok: false, error: REVIEW_FAILURES.steps(2) });
      expect(coop.dispatched).toBe(2);
      expect(attempted).toBe(4);
      expect(cooperative.calls.cancels).toBe(1);

      const stuck = session("sess_stuck", async ({ invoke, thought }) => {
        for (let i = 1; i <= 4; i++) {
          thought(`turn ${i}`);
          await invoke("read_probe", {});
        }
        // The CLI ignores cancellation until the grace period expires.
        return new Promise<never>(() => {});
      }, 25);
      const forced = await budgetReview("rev_cancel_force", stuck.candidate, { withFallback: false });
      expect(forced.result).toEqual({ ok: false, error: REVIEW_FAILURES.steps(2) });
      expect(forced.dispatched).toBe(2);
      expect(stuck.calls.cancels).toBe(1);
      expect(stuck.calls.forced).toBe(true);

      const disconnected = session("sess_step_disconnect", async ({ invoke, thought }) => {
        for (let i = 1; i <= 4; i++) {
          thought(`turn ${i}`);
          await invoke("read_probe", {});
        }
        throw new Error("CLI disconnected during cancel");
      });
      const dropped = await budgetReview("rev_cancel_disconnect", disconnected.candidate);
      expect(dropped.result).toEqual({ ok: false, error: REVIEW_FAILURES.steps(2) });

      // Four invalid attempts exceed the post-limit allowance for finish.
      const invalid = session("sess_bad_finish_disconnect", async ({ invoke, thought }) => {
        for (let i = 1; i <= 6; i++) {
          thought(`turn ${i}`);
          await invoke(i <= 2 ? "read_probe" : "finish", {});
        }
        throw new Error("CLI disconnected after invalid finish cancel");
      });
      const badFinish = await budgetReview("rev_bad_finish_disconnect", invalid.candidate, { withFinish: true });
      expect(badFinish.result).toEqual({ ok: false, error: REVIEW_FAILURES.steps(2) });

      const capped = session("sess_hard_cap_disconnect", async ({ invoke }) => {
        for (let i = 0; i < 501; i++) await invoke("read_probe", {});
        throw new Error("CLI disconnected after hard tool-call cap cancel");
      });
      const overCap = await budgetReview("rev_tool_call_cap", capped.candidate, { steps: 50 });
      expect(overCap.result).toEqual({ ok: false, error: REVIEW_FAILURES.toolCalls(500) });

      // MemoryDreamer groups parallel wave tools under one DreamStepLog entry so post-wave disconnect reports step 2/3.
      const dreamMemory = new MemoryManager(new LocalMemoryProvider(env.store.db));
      const dreamRecords = new WorkerRecordStore(env.store.db);
      await dreamMemory.remember({
        scope: "user",
        projectId: null,
        workerId: null,
        type: "preference",
        source: "extraction",
        userQuote: null,
        content: "Keep wave logs aligned.",
        sourceThreadId: null,
        sourceMessageId: null
      });
      const wave = session("sess_dream_wave", async ({ invoke }) => {
        await Promise.all(Array.from({ length: 4 }, () => invoke("list_entries", {})));
        throw new Error("disconnect after wave 1");
      });
      const dreamerWave = new MemoryDreamer({
        db: env.store.db,
        memory: dreamMemory,
        records: dreamRecords,
        agentStore: env.agentStore,
        projectsStore: env.projects,
        candidates: [wave.candidate],
        contextLimitTokens: 200_000,
        maxSteps: 3
      });
      const dreamWaveRes = await dreamerWave.run("manual", { kind: "user" });
      expect(dreamWaveRes.status).toBe("failed");
      const dreamWaveRow = env.store.db
        .query("SELECT error_json, metadata_json FROM memory_dream_runs WHERE id = ?")
        .get(dreamWaveRes.runId) as { error_json: string | null; metadata_json: string };
      expect(dreamWaveRow.error_json).toContain("memory dream step 2/3 failed");
      const dreamWaveMeta = JSON.parse(dreamWaveRow.metadata_json) as {
        steps: Array<{ step: number; tools: Array<{ name: string }>; failed?: boolean }>;
      };
      expect(dreamWaveMeta.steps.length).toBe(2);
      expect(dreamWaveMeta.steps[0]!.step).toBe(1);
      expect(dreamWaveMeta.steps[0]!.tools.length).toBe(4);
      expect(dreamWaveMeta.steps[1]).toEqual({ step: 2, tools: [], failed: true });

      // The terminal tools can still complete the task after the soft limit.
      const revSoft = session("sess_rev_soft_finish", async ({ invoke, thought }) => {
        for (let i = 1; i <= 3; i++) {
          thought(`t${i}`);
          await invoke("read_probe", {});
        }
        thought("t4");
        await invoke("finish", { reason: "finished after soft limit" });
        return { stopReason: "end_turn" };
      });
      const revFinishState: { finished: { reason: string } | null } = { finished: null };
      const revSoftRes = await runReview({
        runId: "rev_soft_finish_real",
        threadId: "thr_cancel",
        candidates: [revSoft.candidate],
        system: "Review.",
        opening: "Check.",
        state: revFinishState,
        limits: { steps: 2 },
        tools: [
          {
            name: "read_probe",
            description: "Read-only probe",
            parameters: z.object({}),
            handler: async () => "ok"
          },
          {
            name: "finish",
            description: "Finish review",
            parameters: z.object({ reason: z.string() }),
            handler: async ({ reason }) => {
              revFinishState.finished = { reason };
              return "done";
            }
          }
        ]
      });
      expect(revSoftRes).toEqual({ ok: true, reason: "finished after soft limit" });

      const dreamSoft = session("sess_dream_soft_finish", async ({ invoke, thought }) => {
        for (let i = 1; i <= 3; i++) {
          thought(`t${i}`);
          await invoke("list_entries", {});
        }
        thought("t4");
        await invoke("write_brief", {
          content: "## User Brief\n- Persisted after soft turn limit.",
          summary: "saved after soft limit"
        });
        return { stopReason: "end_turn" };
      });
      const dreamerSoft = new MemoryDreamer({
        db: env.store.db,
        memory: dreamMemory,
        records: dreamRecords,
        agentStore: env.agentStore,
        projectsStore: env.projects,
        candidates: [dreamSoft.candidate],
        contextLimitTokens: 200_000,
        maxSteps: 2
      });
      const dreamSoftRes = await dreamerSoft.run("manual", { kind: "user" });
      expect(dreamSoftRes.status).toBe("succeeded");
      expect(dreamMemory.getBrief("user", null)?.content).toBe("## User Brief\n- Persisted after soft turn limit.");
    } finally {
      await mcpServer.dispose();
    }
  });

  test("real AcpTaskRunner completes review and dream as soon as finish / write_brief succeeds despite post-tool disconnect", async () => {
    const env = freshStoresEnv("acp-terminal-tool-");
    const mcpServer = new MandateMcpServer();
    try {
      const session = taskSessions(env.store, mcpServer);

      // 1. Skill review: `finish` succeeds, then CLI disconnects before end_turn -> review still succeeds.
      const review = session("sess_finish_disconnect", async ({ invoke }) => {
        await invoke("finish", { reason: "Saved skill change" });
        throw new Error("CLI disconnected after finish");
      });
      const reviewState: { finished: { reason: string } | null } = { finished: null };
      const reviewEnd = await runReview({
        runId: "rev_term_1",
        threadId: "thr_term_1",
        candidates: [review.candidate],
        system: "Review.",
        opening: "Check.",
        state: reviewState,
        tools: [
          {
            name: "finish",
            description: "Complete review",
            parameters: z.object({ reason: z.string() }),
            handler: async ({ reason }) => {
              reviewState.finished = { reason };
              return { ok: true };
            }
          }
        ]
      });
      expect(reviewEnd).toEqual({ ok: true, reason: "Saved skill change" });
      expect(review.calls.cancels).toBe(1);

      // 2. Memory dream: `write_brief` succeeds, then CLI stops with max_tokens -> brief is still persisted & succeeded.
      const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
      const records = new WorkerRecordStore(env.store.db);
      await memory.remember({
        scope: "user",
        projectId: null,
        workerId: null,
        type: "knowledge",
        source: "extraction",
        userQuote: null,
        content: "Keep release scripts idempotent.",
        sourceThreadId: null,
        sourceMessageId: null
      });
      const dream = session("sess_dream_brief_cutoff", async ({ invoke }) => {
        await invoke("write_brief", {
          content: "## Brief\n- Keep release scripts idempotent.",
          summary: "Wrote brief"
        });
        return { stopReason: "max_tokens" };
      });
      const dreamer = new MemoryDreamer({
        db: env.store.db,
        memory,
        records,
        agentStore: env.agentStore,
        projectsStore: env.projects,
        candidates: [dream.candidate],
        contextLimitTokens: 200_000,
        maxSteps: 5
      });
      const dreamRes = await dreamer.run("manual", { kind: "user" });
      expect(dreamRes.status).toBe("succeeded");
      expect(dream.calls.cancels).toBe(1);
      expect(memory.getBrief("user", null)?.content).toBe("## Brief\n- Keep release scripts idempotent.");
    } finally {
      await mcpServer.dispose();
    }
  });
});
