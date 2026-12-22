import { afterEach, describe, expect, test } from "bun:test";
import {
  FALLBACK_JUDGE_PURPOSE,
  judgeAcpFallback,
  parseFallbackJudgeVerdict,
  pauseDurationForVerdict,
  pauseKindForVerdict,
  type FallbackJudgeInput
} from "../src/server/modules/agent/fallback-judge.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import { MID_TURN_CONTINUATION_NOTE } from "../src/server/modules/acp/acp-turn-helpers.js";
import { type AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { agentRoleOf } from "../src/server/modules/activity/ledger-roles.js";
import { roleLabel } from "../src/client/routes/activity/ledger-copy.js";
import { WakeCanceledError } from "../src/server/modules/agent/wake-canceled-error.js";
import type { JudgementCandidate } from "../src/server/modules/manager-checks/judge.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM, createScriptedStreamLLM } from "./helpers/mock-llm.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import { stub } from "./helpers/typed.js";

function makeAcpTarget(
  providerName: string,
  model: string,
  preset: "droid" | "agy" = "droid"
): ResolvedProviderConfig {
  return {
    provider: "acp",
    providerType: "acp",
    providerName,
    model,
    modelRef: `${providerName}/${model}`,
    baseURL: "",
    apiKey: "",
    organizationId: "",
    reasoningEffort: "provider-default",
    supportsReasoning: true,
    serviceTier: "",
    acp: { preset, command: preset, args: ["acp"] }
  };
}

function makeChatCandidate(
  env: StoresEnv,
  model: ReturnType<typeof createMockLLM>,
  providerName = "judge-provider",
  modelId = "judge-model"
): JudgementCandidate {
  return {
    kind: "chat",
    model,
    provider: "openai",
    reasoningEffort: "low",
    supportsReasoning: true,
    recorder: new AgentLlmCallRecorder({
      store: env.store,
      provider: "openai",
      providerId: providerName,
      providerName,
      model: modelId,
      baseURL: "https://example.invalid/v1",
      apiMode: "streamText"
    })
  };
}

describe("parseFallbackJudgeVerdict and pauseDurationForVerdict", () => {
  test("Activity ledger role and copy register fallback_judge", () => {
    expect(agentRoleOf(FALLBACK_JUDGE_PURPOSE, "personal")).toBe("fallback_judge");
    expect(roleLabel("fallback_judge")).toBe("Fallback judge");
  });

  test("honors explicit quotaRelated over shortReason text and keeps regex fallback when omitted", () => {
    const nonQuota = parseFallbackJudgeVerdict(
      JSON.stringify({ category: "quota_or_long", action: "fallback", resetAfterSeconds: 600, shortReason: "billing portal down (quota check failed)", quotaRelated: false }),
      { alreadyRetried: false, hasFallbackCandidate: true }
    );
    expect(nonQuota?.quotaRelated).toBe(false);
    expect(pauseKindForVerdict(nonQuota!, new Error("provider error 503"))).toBe("other");

    const explicitQuota = parseFallbackJudgeVerdict(
      JSON.stringify({ category: "quota_or_long", action: "fallback", resetAfterSeconds: 900, shortReason: "account capped until top of hour", quotaRelated: true }),
      { alreadyRetried: false, hasFallbackCandidate: true }
    );
    expect(explicitQuota?.quotaRelated).toBe(true);
    expect(pauseKindForVerdict(explicitQuota!, new Error("service unavailable"))).toBe("quota");

    const legacyQuota = parseFallbackJudgeVerdict(
      JSON.stringify({ category: "quota_or_long", action: "fallback", resetAfterSeconds: 900, shortReason: "rate limit 15m" }),
      { alreadyRetried: false, hasFallbackCandidate: true }
    );
    expect(legacyQuota?.quotaRelated).toBeUndefined();
    expect(pauseKindForVerdict(legacyQuota!, new Error("upstream error"))).toBe("quota");
  });
});

describe("judgeAcpFallback execution, budgeting, recording, and cancellation", () => {
  let env: StoresEnv | null = null;
  afterEach(() => {
    env?.cleanup();
    env = null;
  });

  const baseInput = (threadId: string, overrides: Partial<FallbackJudgeInput> = {}): FallbackJudgeInput => ({
    threadId,
    modelRef: "droid/opus",
    providerName: "droid",
    preset: "droid",
    errorMessage: "Rate limit reached. Try again in 25 minutes.",
    alreadyRetried: false,
    hasFallbackCandidate: true,
    persistedPartialProgress: false,
    ...overrides
  });

  test("records fallback_judge llm_calls and falls back to backup chat judge on unreadable answer", async () => {
    env = freshStoresEnv();
    const thread = env.agentStore.getOrCreateThread("personal", null);
    const badPrimary = createMockLLM([{ text: "sorry I cannot output json" }], { mode: "stream", modelId: "j1" });
    const goodBackup = createMockLLM(
      [{ text: JSON.stringify({ category: "quota_or_long", action: "fallback", resetAfterSeconds: 1500, shortReason: "rate limit 25m" }) }],
      { mode: "stream", modelId: "j2" }
    );

    const verdict = await judgeAcpFallback(baseInput(thread.id), {
      models: () => [
        makeChatCandidate(env!, badPrimary, "prov1", "j1"),
        makeChatCandidate(env!, goodBackup, "prov2", "j2")
      ]
    });

    expect(verdict).toEqual({
      category: "quota_or_long",
      action: "fallback",
      resetAfterSeconds: 1500,
      shortReason: "rate limit 25m"
    });

    const rows = env.store.db
      .prepare(`select purpose, model, status, metadata_json from llm_calls where purpose = ? order by rowid asc`)
      .all(FALLBACK_JUDGE_PURPOSE) as Array<{ purpose: string; model: string; status: string; metadata_json: string }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ purpose: FALLBACK_JUDGE_PURPOSE, model: "j1", status: "failed" });
    expect(rows[1]).toMatchObject({ purpose: FALLBACK_JUDGE_PURPOSE, model: "j2", status: "succeeded" });
    expect(JSON.parse(rows[1]!.metadata_json)).toMatchObject({
      failedModel: "droid/opus",
      category: "quota_or_long",
      action: "fallback",
      resetAfterSeconds: 1500
    });
  });

  test("skips backup judge when remaining budget is below minFallbackMs and fails open on timeout", async () => {
    env = freshStoresEnv();
    const thread = env.agentStore.getOrCreateThread("personal", null);
    const slowPrimary = createScriptedStreamLLM([[{ type: "hang" }]], { modelId: "j1" });
    const unusedBackup = createMockLLM([{ text: "{}" }], { mode: "stream", modelId: "j2" });

    const verdict = await judgeAcpFallback(baseInput(thread.id), {
      models: () => [
        makeChatCandidate(env!, slowPrimary, "prov1", "j1"),
        makeChatCandidate(env!, unusedBackup, "prov2", "j2")
      ],
      totalTimeoutMs: 40,
      minFallbackMs: 5_000
    });

    expect(verdict).toBeNull();
    expect(unusedBackup.calls).toHaveLength(0);
  });

  test("aborts immediately with WakeCanceledError when signal aborts", async () => {
    env = freshStoresEnv();
    const thread = env.agentStore.getOrCreateThread("personal", null);
    const controller = new AbortController();
    const slowPrimary = createScriptedStreamLLM([[{ type: "hang" }]], { modelId: "j1" });
    const unusedBackup = createMockLLM([{ text: "{}" }], { mode: "stream", modelId: "j2" });

    setTimeout(() => controller.abort(), 15);
    await expect(
      judgeAcpFallback(baseInput(thread.id, { signal: controller.signal }), {
        models: () => [
          makeChatCandidate(env!, slowPrimary, "prov1", "j1"),
          makeChatCandidate(env!, unusedBackup, "prov2", "j2")
        ],
        totalTimeoutMs: 5_000
      })
    ).rejects.toBeInstanceOf(WakeCanceledError);
    expect(unusedBackup.calls).toHaveLength(0);
  });
});

describe("WakeScheduler L2 fallback judge integration", () => {
  let env: StoresEnv | null = null;
  afterEach(() => {
    env?.cleanup();
    env = null;
  });

  test("retry_once retries the same ACP candidate in place (with continuationNote after mid-turn tools) without switching", async () => {
    const targetA = makeAcpTarget("droid", "opus", "droid");
    const targetB = makeAcpTarget("agy", "gemini", "agy");
    const calls: Array<{ ref: string; continuationNote?: string }> = [];
    const judgeInputs: FallbackJudgeInput[] = [];
    let attempt = 0;

    env = freshStoresEnv();
    const mcpServer = new MandateMcpServer();
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async (input) => {
        calls.push({ ref: input.target.modelRef, continuationNote: input.continuationNote });
        attempt += 1;
        if (attempt === 1) {
          env!.agentStore.appendMessage({
            threadId: input.threadId,
            role: "assistant",
            source: "self",
            wakeId: input.wakeId,
            content: {
              type: "assistant",
              toolCalls: [{ toolCallId: "tc1", toolName: "edit", args: { path: "x.ts" } }],
              endTurn: false
            }
          });
          env!.agentStore.appendMessage({
            threadId: input.threadId,
            role: "user",
            source: "self",
            wakeId: input.wakeId,
            content: { type: "tool_result", toolCallId: "tc1", toolName: "edit", result: "saved" }
          });
          throw new Error("upstream 502 bad gateway");
        }
        input.onBeforeFirstPersist?.();
        env!.agentStore.appendMessage({
          threadId: input.threadId,
          role: "assistant",
          source: "self",
          wakeId: input.wakeId,
          content: { type: "assistant", text: "recovered on A", endTurn: true }
        });
        return { stepCount: 1 };
      },
      dispose: async () => {}
    });

    const pauses = new ModelPauses({ log: () => {} });
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: createMockLLM([], { mode: "stream" }),
      acpRunner,
      modelPauses: pauses,
      acpRetryBackoffMs: 0,
      judgeAcpFallback: async (input) => {
        judgeInputs.push(input);
        return { category: "transient", action: "retry_once", resetAfterSeconds: null, shortReason: "upstream 502" };
      },
      turnCandidatesForThread: () => [
        { kind: "acp", target: targetA },
        { kind: "acp", target: targetB }
      ],
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);
    try {
      const m = env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Fix file" }
      });
      await wakeAndWait(thread.id, "user", m.id);

      expect(judgeInputs).toHaveLength(1);
      expect(judgeInputs[0]).toMatchObject({
        modelRef: "droid/opus",
        alreadyRetried: false,
        hasFallbackCandidate: true,
        persistedPartialProgress: true
      });
      expect(calls).toEqual([
        { ref: "droid/opus", continuationNote: undefined },
        { ref: "droid/opus", continuationNote: MID_TURN_CONTINUATION_NOTE }
      ]);
      expect(env.agentStore.getThreadFallbackState(thread.id)).toBeNull();
      expect(env.agentStore.getMessagesSince(thread.id, 0).filter((msg) => msg.source === "model-switch")).toHaveLength(0);
      expect(pauses.pausedUntil("droid/opus")).toBeNull();
    } finally {
      await mcpServer.dispose();
    }
  });

  test("request_error verdicts wrapped in HTTP 500 never pause the model and settle recovery checks as healthy", async () => {
    const targetA = makeAcpTarget("droid", "opus", "droid");
    let now = 20_000_000;
    const pauses = new ModelPauses({ now: () => now, log: () => {} });

    env = freshStoresEnv();
    const mcpServer = new MandateMcpServer();
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async () => {
        throw Object.assign(new Error("Internal Server Error: unsupported parameter in prompt payload"), { statusCode: 500 });
      },
      dispose: async () => {}
    });

    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: createMockLLM([], { mode: "stream" }),
      acpRunner,
      modelPauses: pauses,
      judgeAcpFallback: async () => ({
        category: "request_error",
        action: "stop",
        resetAfterSeconds: null,
        shortReason: "unsupported prompt parameter"
      }),
      turnCandidatesForThread: () => [{ kind: "acp", target: targetA }],
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);
    try {
      // Three 500-wrapped request_error verdicts must not pause the model globally.
      for (let i = 1; i <= 3; i++) {
        const m = env.agentStore.appendMessage({
          threadId: thread.id,
          role: "user",
          source: "user",
          content: { type: "text", text: `bad req ${i}` }
        });
        await wakeAndWait(thread.id, "user", m.id);
      }
      expect(pauses.pausedUntil("droid/opus")).toBeNull();

      // A recovery probe that receives request_error proves the provider answered and ends its pause.
      const until = pauses.pause("droid/opus", { durationMs: 5 * 60_000, reason: "prior outage" });
      now = until + 1_000;
      const m4 = env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "probe with bad param" }
      });
      await wakeAndWait(thread.id, "user", m4.id);
      expect(pauses.blockedUntil("droid/opus")).toBeNull();
    } finally {
      await mcpServer.dispose();
    }
  });

  test("provider_refusal falls back without pausing the healthy model and settles recovery checks as answered", async () => {
    const parsed = parseFallbackJudgeVerdict(
      JSON.stringify({ category: "provider_refusal", action: "fallback", resetAfterSeconds: null, shortReason: "content safety refusal" }),
      { alreadyRetried: false, hasFallbackCandidate: true }
    );
    expect(parsed).toEqual({
      category: "provider_refusal",
      action: "fallback",
      resetAfterSeconds: null,
      shortReason: "content safety refusal"
    });
    expect(pauseDurationForVerdict(parsed!)).toBeNull();
    expect(parseFallbackJudgeVerdict(
      JSON.stringify({ category: "provider_refusal", action: "retry_once", resetAfterSeconds: null, shortReason: "content safety refusal" }),
      { alreadyRetried: false, hasFallbackCandidate: true }
    )?.action).toBe("fallback");
    expect(parseFallbackJudgeVerdict(
      JSON.stringify({ category: "provider_refusal", action: "fallback", resetAfterSeconds: null, shortReason: "content safety refusal" }),
      { alreadyRetried: false, hasFallbackCandidate: false }
    )?.action).toBe("stop");

    const targetA = makeAcpTarget("droid", "opus", "droid");
    const targetB = makeAcpTarget("agy", "neon", "agy");
    let now = 30_000_000;
    const pauses = new ModelPauses({ now: () => now, log: () => {} });
    const attempted: string[] = [];

    env = freshStoresEnv();
    const mcpServer = new MandateMcpServer();
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async (input) => {
        attempted.push(`${input.target.providerName}/${input.target.model}`);
        if (input.target.model === "opus") {
          throw new Error("PROHIBITED_CONTENT: Output blocked by provider safety policy.");
        }
        input.onBeforeFirstPersist?.();
        env!.agentStore.appendMessage({
          threadId: input.threadId,
          role: "assistant",
          source: "self",
          wakeId: input.wakeId,
          content: { type: "assistant", text: "Answered by fallback candidate.", endTurn: true }
        });
        return { stepCount: 1 };
      },
      dispose: async () => {}
    });

    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: createMockLLM([], { mode: "stream" }),
      acpRunner,
      modelPauses: pauses,
      judgeAcpFallback: async () => ({
        category: "provider_refusal",
        action: "fallback",
        resetAfterSeconds: null,
        shortReason: "content safety refusal"
      }),
      turnCandidatesForThread: () => [
        { kind: "acp", target: targetA },
        { kind: "acp", target: targetB }
      ],
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);
    try {
      const m = env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "analyze security sample" }
      });
      await wakeAndWait(thread.id, "user", m.id);
      expect(attempted).toEqual(["droid/opus", "agy/neon"]);
      expect(pauses.pausedUntil("droid/opus")).toBeNull();
    } finally {
      await mcpServer.dispose();
    }
  });

  test("scheduler dispose during an in-flight ACP turn aborts without calling fallback_judge, pausing models, or marking wake canceled", async () => {
    const targetA = makeAcpTarget("agy", "neon", "agy");
    const targetB = makeAcpTarget("droid", "opus", "droid");
    let now = 40_000_000;
    const pauses = new ModelPauses({ now: () => now, log: () => {} });
    const attempted: string[] = [];
    let judgeCalls = 0;
    let postWakeCalls = 0;
    let acpStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => { acpStarted = resolve; });
    let rejectAcp!: (err: Error) => void;

    env = freshStoresEnv();
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async (input) => {
        attempted.push(`${input.target.providerName}/${input.target.model}`);
        acpStarted();
        return await new Promise((_, reject) => {
          rejectAcp = reject;
        });
      },
      dispose: async () => {}
    });

    const { scheduler } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: createMockLLM([], { mode: "stream" }),
      acpRunner,
      modelPauses: pauses,
      postWakeHook: () => { postWakeCalls += 1; },
      judgeAcpFallback: async () => {
        judgeCalls += 1;
        return { category: "transient", action: "fallback", resetAfterSeconds: null, shortReason: "connection closed" };
      },
      turnCandidatesForThread: () => [
        { kind: "acp", target: targetA },
        { kind: "acp", target: targetB }
      ],
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);
    const m = env.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "keep working" }
    });
    const wakeId = scheduler.wake(thread.id, "user", m.id);
    expect(wakeId).not.toBeNull();
    await startedPromise;

    // Simulate graceful shutdown: wakeScheduler.dispose() runs, then ACP subprocess tears down with "ACP connection closed".
    scheduler.dispose();
    rejectAcp(new Error("ACP connection closed"));

    // Wait for the scheduler's in-memory lock to release.
    await new Promise<void>((resolve) => {
      const check = () => (scheduler.isThreadBusy(thread.id) ? setTimeout(check, 5) : resolve());
      check();
    });

    expect(attempted).toEqual(["agy/neon"]);
    expect(judgeCalls).toBe(0);
    expect(postWakeCalls).toBe(0);
    expect(pauses.pausedUntil("agy/neon")).toBeNull();
    // Wake stays `running` in SQLite so next startup's recoverInterruptedWakes("restart") resumes it.
    expect(env.agentStore.getWakeById(wakeId!)?.status).toBe("running");
    // No new wakes start after dispose().
    expect(scheduler.wake(thread.id, "user", m.id)).toBeNull();
  });

  test("scheduler dispose followed immediately by closing SQLite unwinds in-flight wake without reading the closed database", async () => {
    const targetA = makeAcpTarget("agy", "neon", "agy");
    let acpStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => { acpStarted = resolve; });
    let rejectAcp!: (err: Error) => void;

    env = freshStoresEnv();
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async () => {
        acpStarted();
        return await new Promise((_, reject) => {
          rejectAcp = reject;
        });
      },
      dispose: async () => {}
    });

    const { scheduler } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: createMockLLM([], { mode: "stream" }),
      acpRunner,
      turnCandidatesForThread: () => [{ kind: "acp", target: targetA }],
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);
    const m = env.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "shutdown race" }
    });
    expect(scheduler.wake(thread.id, "user", m.id)).not.toBeNull();
    await startedPromise;

    // Close SQLite immediately after dispose(), before the aborted wake finishes unwinding.
    scheduler.dispose();
    env.store.db.close();
    rejectAcp(new Error("ACP connection closed"));

    await new Promise<void>((resolve) => {
      const check = () => (scheduler.isThreadBusy(thread.id) ? setTimeout(check, 5) : resolve());
      check();
    });
    expect(scheduler.isThreadBusy(thread.id)).toBe(false);
  });

});
