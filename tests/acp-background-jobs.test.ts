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
import { LLM_STREAM_IDLE_TIMEOUT_MS } from "../src/server/modules/llm/timeouts.js";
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
import { freshStoresEnv, seedProject } from "./helpers/fixtures.js";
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
            if (runInput.tools.maxSteps !== undefined && toolSteps >= runInput.tools.maxSteps) {
              stepLimitRejected = true;
              const msg = `Tool step limit (${runInput.tools.maxSteps}) reached. Finish now.`;
              toolOutcomes.push({ name: spec.name, isError: true, error: msg });
              runInput.tools.onToolExecuted?.({ call, outcome: { isError: true, error: msg } });
              continue;
            }
            const heldReason = runInput.tools.beforeToolCall?.(call) ?? null;
            toolSteps++;
            if (heldReason !== null) {
              toolOutcomes.push({ name: spec.name, isError: true, error: heldReason });
              runInput.tools.onToolExecuted?.({ call, outcome: { isError: true, error: heldReason } });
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

  test("memory extraction records ACP max_tokens cut-off as failed and falls back to native candidate", async () => {
    const env = freshStoresEnv("acp-extract-fb-");
    const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
    const records = new WorkerRecordStore(env.store.db);

    const acpCandidate = makeFakeAcpCandidate({
      store: env.store,
      script: {
        reply: '{"entries":[{"type":"preference"',
        stopReason: "max_tokens"
      }
    });
    const nativeModel = createMockLLM([
      {
        text: JSON.stringify({
          entries: [{ type: "knowledge", scope: "user", content: "Staging uses port 8081." }]
        })
      }
    ]);

    const result = await extractFromWindow({
      memory,
      records,
      candidates: [
        acpCandidate,
        { model: nativeModel, provider: "openai", supportsReasoning: undefined }
      ],
      repeatCheck: [],
      trigger: "compression",
      threadId: "thr_extract_fb",
      messages: [said("Staging uses port 8081.")],
      projects: [],
      worker: null,
      budgetTokens: 50_000
    });

    expect(result.processed).toBe(true);
    expect(result.created).toBe(1);

    const acpRow = env.store.db
      .query("SELECT status, error_json FROM llm_calls WHERE api_mode = 'acp'")
      .get() as { status: string; error_json: string };
    expect(acpRow.status).toBe("failed");
    expect(acpRow.error_json).toContain(OUTPUT_LIMIT_FAILURE);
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
    expect(observedDreamIdleTimeoutMs).toBe(LLM_STREAM_IDLE_TIMEOUT_MS);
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

  test("memory dream falls back across native/ACP boundaries after read-only steps, but refuses fallback after apply_action", async () => {
    const env = freshStoresEnv("acp-dream-fb-");
    const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
    const records = new WorkerRecordStore(env.store.db);
    seedProject(env.projects, { name: "alpha", tmuxSessionName: "md-alpha" });

    const entry = await memory.remember({
      scope: "user",
      projectId: null,
      workerId: null,
      type: "knowledge",
      source: "extraction",
      userQuote: null,
      content: "Original memory content.",
      sourceThreadId: null,
      sourceMessageId: null
    });

    // 1. ACP fails before any mutation -> native fallback succeeds.
    const failingAcp = makeFakeAcpCandidate({
      store: env.store,
      script: { error: new Error("upstream unavailable") }
    });
    const nativeFallback = createMockLLM([
      {
        toolCalls: [
          {
            toolCallId: "tc_wb",
            toolName: "write_brief",
            args: { content: "## Brief\n- Written by native fallback.", summary: "fallback" }
          }
        ],
        finishReason: "tool-calls"
      }
    ]);
    const dreamer1 = new MemoryDreamer({
      db: env.store.db,
      memory,
      records,
      agentStore: env.agentStore,
      projectsStore: env.projects,
      candidates: [failingAcp, { model: nativeFallback, provider: "openai", modelName: "gpt-5.5" }],
      contextLimitTokens: 200_000,
      maxSteps: 5
    });
    const res1 = await dreamer1.run("manual", { kind: "user" });
    expect(res1.status).toBe("succeeded");
    expect(memory.getBrief("user", null)?.content).toBe("## Brief\n- Written by native fallback.");

    // 2. Native completes a read-only step (list_entries) and fails on step 2 -> ACP fallback takes over and succeeds.
    const nativeReadOnlyThenFail = createMockLLM([
      {
        toolCalls: [{ toolCallId: "tc_list", toolName: "list_entries", args: {} }],
        finishReason: "tool-calls"
      },
      { error: new Error("The operation timed out.") }
    ]);
    const acpFallbackAfterReadOnly = makeFakeAcpCandidate({
      store: env.store,
      script: {
        toolCalls: [
          {
            name: "write_brief",
            args: { content: "## Brief\n- Written by ACP fallback after read-only step.", summary: "acp fallback" }
          }
        ]
      }
    });
    const dreamer2 = new MemoryDreamer({
      db: env.store.db,
      memory,
      records,
      agentStore: env.agentStore,
      projectsStore: env.projects,
      candidates: [
        { model: nativeReadOnlyThenFail, provider: "openai", modelName: "gpt-5.5" },
        acpFallbackAfterReadOnly
      ],
      contextLimitTokens: 200_000,
      maxSteps: 5
    });
    const res2 = await dreamer2.run("manual", { kind: "user" });
    expect(res2.status).toBe("succeeded");
    expect(memory.getBrief("user", null)?.content).toBe("## Brief\n- Written by ACP fallback after read-only step.");

    // 3. ACP applies an action and then errors -> must NOT fall back to native.
    let nativeCalled = false;
    const mutatingThenFailingAcp = makeFakeAcpCandidate({
      store: env.store,
      script: {
        toolCalls: [
          {
            name: "apply_action",
            args: {
              type: "update",
              memoryId: entry.id,
              content: "Updated memory content.",
              reason: "clarified detail"
            }
          }
        ],
        error: new Error("connection reset after mutation")
      }
    });
    const wrappedNative = new Proxy(
      createMockLLM([
        {
          toolCalls: [
            {
              toolCallId: "tc_never",
              toolName: "write_brief",
              args: { content: "should never run", summary: "never" }
            }
          ],
          finishReason: "tool-calls"
        }
      ]),
      {
        get(target, prop, receiver) {
          if (prop === "doStream") nativeCalled = true;
          return Reflect.get(target, prop, receiver);
        }
      }
    );

    const dreamer3 = new MemoryDreamer({
      db: env.store.db,
      memory,
      records,
      agentStore: env.agentStore,
      projectsStore: env.projects,
      candidates: [mutatingThenFailingAcp, { model: wrappedNative, provider: "openai", modelName: "gpt-5.5" }],
      contextLimitTokens: 200_000,
      maxSteps: 5
    });
    const res3 = await dreamer3.run("manual", { kind: "user" });
    expect(res3.status).toBe("failed");
    expect(res3.appliedCount).toBe(1);
    expect(nativeCalled).toBe(false);
    expect((await memory.get(entry.id))?.content).toBe("Updated memory content.");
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

  test("skillTidy runs on pure ACP with spoolResults=false inline >35KB read and stages rewrite + finish", async () => {
    const env = freshStoresEnv("acp-tidy-");
    const skills = new LearnedSkillStore(env.store.db, () => new Set());
    // Exceeds both ToolDispatcher's 30k default spool threshold and MandateMcpServer's 8 KiB cap,
    // while remaining under LearnedSkillStore's 40,000-char / 500-line body caps.
    const line = `${"Step detail text for inline read verification. ".repeat(8)}\n`;
    const largeBody = `# Release Checklist\n${line.repeat(100)}`;
    expect(largeBody.length).toBeGreaterThan(35_000);
    expect(largeBody.length).toBeLessThan(40_000);

    const created = skills.create({
      name: "release-checklist",
      description: "Release verification checklist",
      body: largeBody,
      where: { scope: "user" },
      by: "review",
      reason: "initial seed"
    });
    expect(created.ok).toBe(true);

    const state: TidyState = { readRevisions: new Map(), staged: [], finished: null };
    const tools = buildTidyTools(
      {
        store: skills,
        projects: () => [],
        projectName: () => null,
        lookupTools: []
      },
      state
    );

    let observedSpoolResults: boolean | undefined;
    let observedTidyIdleTimeoutMs: number | undefined;
    let observedReadBodyLength = 0;
    const candidate = makeFakeAcpCandidate({
      store: env.store,
      script: {
        toolCalls: [
          { name: "skill", args: { action: "read", name: "release-checklist" } },
          {
            name: "skill",
            args: {
              action: "rewrite",
              name: "release-checklist",
              revision: 1,
              body: "# Release Checklist\n1. Run preflight.\n2. Tag release.",
              reason: "tightened checklist"
            }
          },
          { name: "finish", args: { reason: "Tidied release-checklist" } }
        ],
        onRun: (runInput, outcomes) => {
          observedSpoolResults = runInput.tools?.spoolResults;
          observedTidyIdleTimeoutMs = runInput.idleTimeoutMs;
          const readResult = outcomes[0]?.result as { body?: string } | undefined;
          observedReadBodyLength = readResult?.body?.length ?? 0;
        }
      }
    });

    const end = await runReview({
      runId: "tidy_acp_1",
      threadId: "tidy_acp_1",
      record: { purpose: "skill_tidy", scopeType: "skill_tidy", scopeId: "tidy_acp_1" },
      candidates: [candidate],
      system: "Tidy learned skills.",
      opening: "Review release-checklist.",
      tools,
      state
    });

    expect(end).toEqual({ ok: true, reason: "Tidied release-checklist" });
    expect(observedSpoolResults).toBe(false);
    expect(observedTidyIdleTimeoutMs).toBe(LLM_STREAM_IDLE_TIMEOUT_MS);
    expect(observedReadBodyLength).toBe(largeBody.length);
    expect(state.staged.length).toBe(1);
    expect(state.staged[0]!.kind).toBe("rewrite");
    expect(state.readRevisions.size).toBe(1);

    const callRow = env.store.db
      .query("SELECT purpose, api_mode, status FROM llm_calls WHERE purpose = 'skill_tidy'")
      .get() as { purpose: string; api_mode: string; status: string };
    expect(callRow).toEqual({ purpose: "skill_tidy", api_mode: "acp", status: "succeeded" });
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
    const stepLimitAcp = makeFakeAcpCandidate({
      store: env.store,
      script: {
        toolCalls: [
          { name: "noop_read", args: {} },
          { name: "noop_read", args: {} },
          { name: "noop_read", args: {} }
        ],
        reply: "ran out of steps"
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
    // Simulate an ACP + native extraction/dream route.
    const acpStep = config.agent.personal;
    const nativeStep = config.agent.personalFallbacks[0]!;
    config.agent.extraction = acpStep;
    config.agent.extractionFallbacks = [nativeStep];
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

  test("real AcpTaskRunner cancels runaway ACP review on step budget exhaustion (cooperative cancel and forced grace)", async () => {
    const env = freshStoresEnv("acp-step-cancel-");
    const mcpServer = new MandateMcpServer();
    try {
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
        store: env.store,
        provider: "acp",
        providerType: "acp",
        providerId: "mockacp",
        providerName: "mockacp",
        model: "gpt-5.5",
        baseURL: "",
        apiMode: "acp"
      });

      // Case 1: CLI honors cancel -> stops right after step budget is exceeded, no fallback to native.
      let invoke1!: (toolName: string, args: unknown) => Promise<unknown>;
      let cancelCalls1 = 0;
      let dispatched1 = 0;
      let attempted1 = 0;
      let nativeCalled1 = false;
      const clientManager1 = {
        ensureProcess: async () => ({ config: target.acp, initResult: { agentCapabilities: {} }, closed: false }),
        beginTurn() {},
        endTurn() {},
        terminateThread() {},
        terminateProcess() {},
        releaseSession() {},
        cancel: async () => {
          cancelCalls1++;
        },
        createSession: async (_m: unknown, opts: { invokeTool?: (toolName: string, args: unknown) => Promise<unknown> }) => {
          invoke1 = opts.invokeTool!;
          return {
            sessionId: "sess_coop",
            configOptions: [],
            availableModelIds: [],
            currentModelId: null,
            systemPromptApplied: true
          };
        },
        applyModelAndEffort: async () => ({}),
        subscribeSession: () => () => {},
        subscribePermissionRejection: () => () => {},
        prompt: async () => {
          for (let i = 0; i < 20; i++) {
            await invoke1("read_probe", {});
            attempted1++;
            if (cancelCalls1 > 0) return { stopReason: "cancelled" };
          }
          return { stopReason: "end_turn" };
        }
      } as unknown as AcpClientManager;

      const runner1 = new AcpTaskRunner({ clientManager: clientManager1, mcpServer, cancelGraceMs: 50 });
      const trackedNative1 = new Proxy(createMockLLM([{ text: "should not fall back" }]), {
        get(t, prop, receiver) {
          if (prop === "doStream") nativeCalled1 = true;
          return Reflect.get(t, prop, receiver);
        }
      });
      const res1 = await runReview({
        runId: "rev_cancel_coop",
        threadId: "thr_cancel",
        candidates: [
          { kind: "acp", provider: "acp", modelName: target.model, target, runner: runner1, recorder },
          { model: trackedNative1, provider: "openai", modelName: "gpt-5.5" }
        ],
        system: "Review.",
        opening: "Check.",
        state: { finished: null },
        limits: { steps: 2 },
        tools: [
          {
            name: "read_probe",
            description: "Read-only probe",
            parameters: z.object({}),
            handler: async () => {
              dispatched1++;
              return "ok";
            }
          }
        ]
      });

      expect(res1).toEqual({ ok: false, error: REVIEW_FAILURES.steps(2) });
      expect(dispatched1).toBe(2);
      expect(attempted1).toBe(3);
      expect(cancelCalls1).toBe(1);
      expect(nativeCalled1).toBe(false);

      // Case 2: CLI ignores cancel -> cancelGraceMs force-terminates and still returns terminal step-limit failure.
      let invoke2!: (toolName: string, args: unknown) => Promise<unknown>;
      let cancelCalls2 = 0;
      let forceTerminated2 = false;
      let dispatched2 = 0;
      const clientManager2 = {
        ensureProcess: async () => ({ config: target.acp, initResult: { agentCapabilities: {} }, closed: false }),
        beginTurn() {},
        endTurn() {},
        terminateThread() {},
        terminateProcess: (_m: unknown, opts?: { force?: boolean }) => {
          if (opts?.force) forceTerminated2 = true;
        },
        releaseSession() {},
        cancel: async () => {
          cancelCalls2++;
        },
        createSession: async (_m: unknown, opts: { invokeTool?: (toolName: string, args: unknown) => Promise<unknown> }) => {
          invoke2 = opts.invokeTool!;
          return {
            sessionId: "sess_stuck",
            configOptions: [],
            availableModelIds: [],
            currentModelId: null,
            systemPromptApplied: true
          };
        },
        applyModelAndEffort: async () => ({}),
        subscribeSession: () => () => {},
        subscribePermissionRejection: () => () => {},
        prompt: async () => {
          await invoke2("read_probe", {});
          await invoke2("read_probe", {});
          await invoke2("read_probe", {});
          // Simulate a stuck CLI ignoring session/cancel.
          return await new Promise<never>(() => {});
        }
      } as unknown as AcpClientManager;

      const runner2 = new AcpTaskRunner({ clientManager: clientManager2, mcpServer, cancelGraceMs: 25 });
      const res2 = await runReview({
        runId: "rev_cancel_force",
        threadId: "thr_cancel",
        candidates: [{ kind: "acp", provider: "acp", modelName: target.model, target, runner: runner2, recorder }],
        system: "Review.",
        opening: "Check.",
        state: { finished: null },
        limits: { steps: 2 },
        tools: [
          {
            name: "read_probe",
            description: "Read-only probe",
            parameters: z.object({}),
            handler: async () => {
              dispatched2++;
              return "ok";
            }
          }
        ]
      });

      expect(res2).toEqual({ ok: false, error: REVIEW_FAILURES.steps(2) });
      expect(dispatched2).toBe(2);
      expect(cancelCalls2).toBe(1);
      expect(forceTerminated2).toBe(true);

      // Case 3: CLI disconnects/rejects prompt after step limit is hit -> still returns step-limit failure, NO fallback.
      let invoke3!: (toolName: string, args: unknown) => Promise<unknown>;
      let nativeCalled3 = false;
      const clientManager3 = {
        ensureProcess: async () => ({ config: target.acp, initResult: { agentCapabilities: {} }, closed: false }),
        beginTurn() {},
        endTurn() {},
        terminateThread() {},
        terminateProcess() {},
        releaseSession() {},
        cancel: async () => {},
        createSession: async (_m: unknown, opts: { invokeTool?: (toolName: string, args: unknown) => Promise<unknown> }) => {
          invoke3 = opts.invokeTool!;
          return {
            sessionId: "sess_step_disconnect",
            configOptions: [],
            availableModelIds: [],
            currentModelId: null,
            systemPromptApplied: true
          };
        },
        applyModelAndEffort: async () => ({}),
        subscribeSession: () => () => {},
        subscribePermissionRejection: () => () => {},
        prompt: async () => {
          await invoke3("read_probe", {});
          await invoke3("read_probe", {});
          await invoke3("read_probe", {});
          throw new Error("CLI disconnected during cancel");
        }
      } as unknown as AcpClientManager;
      const runner3 = new AcpTaskRunner({ clientManager: clientManager3, mcpServer, cancelGraceMs: 50 });
      const trackedNative3 = new Proxy(createMockLLM([{ text: "should not fall back on disconnect" }]), {
        get(t, prop, receiver) {
          if (prop === "doStream") nativeCalled3 = true;
          return Reflect.get(t, prop, receiver);
        }
      });
      const res3 = await runReview({
        runId: "rev_cancel_disconnect",
        threadId: "thr_cancel",
        candidates: [
          { kind: "acp", provider: "acp", modelName: target.model, target, runner: runner3, recorder },
          { model: trackedNative3, provider: "openai", modelName: "gpt-5.5" }
        ],
        system: "Review.",
        opening: "Check.",
        state: { finished: null },
        limits: { steps: 2 },
        tools: [
          {
            name: "read_probe",
            description: "Read-only probe",
            parameters: z.object({}),
            handler: async () => "ok"
          }
        ]
      });
      expect(res3).toEqual({ ok: false, error: REVIEW_FAILURES.steps(2) });
      expect(nativeCalled3).toBe(false);
    } finally {
      await mcpServer.dispose();
    }
  });

  test("real AcpTaskRunner completes review and dream as soon as finish / write_brief succeeds despite post-tool disconnect", async () => {
    const env = freshStoresEnv("acp-terminal-tool-");
    const mcpServer = new MandateMcpServer();
    try {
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
        store: env.store,
        provider: "acp",
        providerType: "acp",
        providerId: "mockacp",
        providerName: "mockacp",
        model: "gpt-5.5",
        baseURL: "",
        apiMode: "acp"
      });

      // 1. Skill review: `finish` succeeds, then CLI disconnects before end_turn -> review still succeeds.
      let invokeReview!: (toolName: string, args: unknown) => Promise<unknown>;
      let reviewCancelCalls = 0;
      const reviewManager = {
        ensureProcess: async () => ({ config: target.acp, initResult: { agentCapabilities: {} }, closed: false }),
        beginTurn() {},
        endTurn() {},
        terminateThread() {},
        terminateProcess() {},
        releaseSession() {},
        cancel: async () => {
          reviewCancelCalls++;
        },
        createSession: async (_m: unknown, opts: { invokeTool?: (toolName: string, args: unknown) => Promise<unknown> }) => {
          invokeReview = opts.invokeTool!;
          return {
            sessionId: "sess_finish_disconnect",
            configOptions: [],
            availableModelIds: [],
            currentModelId: null,
            systemPromptApplied: true
          };
        },
        applyModelAndEffort: async () => ({}),
        subscribeSession: () => () => {},
        subscribePermissionRejection: () => () => {},
        prompt: async () => {
          await invokeReview("finish", { reason: "Saved skill change" });
          throw new Error("CLI disconnected after finish");
        }
      } as unknown as AcpClientManager;
      const reviewRunner = new AcpTaskRunner({ clientManager: reviewManager, mcpServer, cancelGraceMs: 50 });
      const reviewState: { finished: { reason: string } | null } = { finished: null };
      const reviewEnd = await runReview({
        runId: "rev_term_1",
        threadId: "thr_term_1",
        candidates: [{ kind: "acp", provider: "acp", modelName: target.model, target, runner: reviewRunner, recorder }],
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
      expect(reviewCancelCalls).toBe(1);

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
      let invokeDream!: (toolName: string, args: unknown) => Promise<unknown>;
      let dreamCancelCalls = 0;
      const dreamManager = {
        ensureProcess: async () => ({ config: target.acp, initResult: { agentCapabilities: {} }, closed: false }),
        beginTurn() {},
        endTurn() {},
        terminateThread() {},
        terminateProcess() {},
        releaseSession() {},
        cancel: async () => {
          dreamCancelCalls++;
        },
        createSession: async (_m: unknown, opts: { invokeTool?: (toolName: string, args: unknown) => Promise<unknown> }) => {
          invokeDream = opts.invokeTool!;
          return {
            sessionId: "sess_dream_brief_cutoff",
            configOptions: [],
            availableModelIds: [],
            currentModelId: null,
            systemPromptApplied: true
          };
        },
        applyModelAndEffort: async () => ({}),
        subscribeSession: () => () => {},
        subscribePermissionRejection: () => () => {},
        prompt: async () => {
          await invokeDream("write_brief", {
            content: "## Brief\n- Keep release scripts idempotent.",
            summary: "Wrote brief"
          });
          return { stopReason: "max_tokens" };
        }
      } as unknown as AcpClientManager;
      const dreamRunner = new AcpTaskRunner({ clientManager: dreamManager, mcpServer, cancelGraceMs: 50 });
      const dreamer = new MemoryDreamer({
        db: env.store.db,
        memory,
        records,
        agentStore: env.agentStore,
        projectsStore: env.projects,
        candidates: [{ kind: "acp", provider: "acp", modelName: target.model, target, runner: dreamRunner, recorder }],
        contextLimitTokens: 200_000,
        maxSteps: 5
      });
      const dreamRes = await dreamer.run("manual", { kind: "user" });
      expect(dreamRes.status).toBe("succeeded");
      expect(dreamCancelCalls).toBe(1);
      expect(memory.getBrief("user", null)?.content).toBe("## Brief\n- Keep release scripts idempotent.");
    } finally {
      await mcpServer.dispose();
    }
  });
});
