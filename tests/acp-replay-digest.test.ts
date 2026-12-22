import { afterEach, describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import {
  ACP_REPLAY_DIGEST_PURPOSE,
  ACP_REPLAY_DIGEST_RESERVE_BYTES,
  summarizeOmittedAcpReplay
} from "../src/server/modules/acp/acp-replay-digest.js";
import {
  AGY_SUMMARY_PROMPT_MAX_BYTES,
  packMessagesToContentBlocksWithMeta
} from "../src/server/modules/acp/acp-turn-helpers.js";
import { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { AcpSessionStore } from "../src/server/modules/acp/acp-session-store.js";
import type { AcpClientManager, ManagedAcpProcess } from "../src/server/modules/acp/acp-client-manager.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { agentRoleOf, agentRoleWhere } from "../src/server/modules/activity/ledger-roles.js";
import { estimateTextTokens } from "../src/server/modules/agent/compression.js";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import { WakeCanceledError } from "../src/server/modules/agent/wake-canceled-error.js";
import type { ToolDispatcher } from "../src/server/modules/agent/wake-loop.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM, createScriptedStreamLLM } from "./helpers/mock-llm.js";
import { stub } from "./helpers/typed.js";

function makeMsg(
  seq: number,
  partial: Omit<AgentMessage, "id" | "threadId" | "seq" | "sourceThreadId" | "wakeId" | "createdAt"> & {
    createdAt?: string;
  }
): AgentMessage {
  return {
    id: `msg_${seq}`,
    threadId: "thr_digest",
    seq,
    role: partial.role,
    source: partial.source,
    sourceThreadId: null,
    wakeId: null,
    content: partial.content,
    createdAt: partial.createdAt ?? "2026-12-23T10:00:00.000Z"
  };
}

function textOf(blocks: readonly acp.ContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

describe("ACP omitted-replay digest and warm in-place compaction", () => {
  let env: StoresEnv | null = null;

  afterEach(() => {
    env?.cleanup();
    env = null;
  });

  test("packMessagesToContentBlocksWithMeta injects a bounded digest before recent turns without exceeding maxPromptBytes", async () => {
    const messages: AgentMessage[] = [];
    for (let i = 1; i <= 20; i++) {
      messages.push(
        makeMsg(i * 2 - 1, {
          role: "user",
          source: "user",
          content: { type: "text", text: `HIST_USER_${i}_${"a".repeat(800)}` }
        }),
        makeMsg(i * 2, {
          role: "assistant",
          source: "self",
          content: { type: "assistant", text: `HIST_ASST_${i}_${"b".repeat(800)}` }
        })
      );
    }
    messages.push(
      makeMsg(99, {
        role: "user",
        source: "user",
        content: { type: "text", text: "CURRENT_TURN_ASK" }
      })
    );

    const seenCalls: Array<{ count: number; maxDigestBytes: number; text: string }> = [];
    const maxPromptBytes = 14_000;
    const packed = await packMessagesToContentBlocksWithMeta({
      messages,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null,
      maxPromptBytes,
      reserveOmittedDigestBytes: 2_500,
      summarizeOmittedHistory: async ({ omittedMessages, omittedText, maxDigestBytes }) => {
        seenCalls.push({
          count: omittedMessages.length,
          maxDigestBytes,
          text: omittedText
        });
        // Deliberately return an oversized CJK + emoji digest to verify safe UTF-8 clamping.
        return `- 决策摘要：已完成前置排查与方案确认。\n${"关键细节😀".repeat(800)}`;
      }
    });

    expect(seenCalls).toHaveLength(1);
    expect(seenCalls[0]!.count).toBe(packed.omittedHistoryCount);
    expect(seenCalls[0]!.text).toContain("HIST_USER_1_");
    expect(packed.omittedHistoryCount).toBeGreaterThan(0);
    expect(packed.omittedHistoryDigestApplied).toBe(true);
    // Oversized digest was byte-clamped, so it helps the immediate turn without
    // marking the omitted range complete for warm compaction.
    expect(packed.omittedHistoryDigestComplete).toBe(false);

    const promptText = textOf(packed.blocks);
    expect(Buffer.byteLength(promptText, "utf8")).toBeLessThanOrEqual(maxPromptBytes);
    expect(promptText).toContain("[Digest of earlier conversation history (");
    expect(promptText).toContain("决策摘要：已完成前置排查与方案确认");
    expect(promptText).toContain("CURRENT_TURN_ASK");
    expect(hasLoneSurrogate(promptText)).toBe(false);
    // Digest appears before the contiguous recent suffix.
    expect(promptText.indexOf("[Digest of earlier conversation history")).toBeLessThan(
      promptText.indexOf("HIST_ASST_20_")
    );
  });

  test("packMessagesToContentBlocksWithMeta skips digest when all history fits, fails open on error, and rethrows WakeCanceledError", async () => {
    const smallMessages: AgentMessage[] = [
      makeMsg(1, { role: "user", source: "user", content: { type: "text", text: "Hello" } }),
      makeMsg(2, { role: "assistant", source: "self", content: { type: "assistant", text: "Hi!" } }),
      makeMsg(3, { role: "user", source: "user", content: { type: "text", text: "Next" } })
    ];
    let called = 0;
    const fitPacked = await packMessagesToContentBlocksWithMeta({
      messages: smallMessages,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null,
      maxPromptBytes: 10_000,
      reserveOmittedDigestBytes: 2_000,
      summarizeOmittedHistory: async () => {
        called += 1;
        return "should not run";
      }
    });
    expect(called).toBe(0);
    expect(fitPacked.omittedHistoryCount).toBe(0);
    expect(fitPacked.omittedHistoryDigestApplied).toBe(false);

    const largeMessages: AgentMessage[] = [
      makeMsg(1, { role: "user", source: "user", content: { type: "text", text: `OLD_1_${"x".repeat(6_000)}` } }),
      makeMsg(2, { role: "assistant", source: "self", content: { type: "assistant", text: `OLD_2_${"y".repeat(6_000)}` } }),
      makeMsg(3, { role: "user", source: "user", content: { type: "text", text: "Current ask" } })
    ];

    const fallbackPacked = await packMessagesToContentBlocksWithMeta({
      messages: largeMessages,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null,
      maxPromptBytes: 5_000,
      reserveOmittedDigestBytes: 1_500,
      summarizeOmittedHistory: async () => {
        throw new Error("fast model down");
      }
    });
    expect(fallbackPacked.omittedHistoryCount).toBeGreaterThan(0);
    expect(fallbackPacked.omittedHistoryDigestApplied).toBe(false);
    expect(textOf(fallbackPacked.blocks)).toContain("[Earlier conversation history omitted (");

    // Reclaiming reserved digest bytes on failure must keep as many recent turns as no-digest packing.
    const mediumMessages: AgentMessage[] = [];
    for (let i = 1; i <= 20; i++) {
      mediumMessages.push(
        makeMsg(i * 2 - 1, {
          role: "user",
          source: "user",
          content: { type: "text", text: `RECLAIM_U_${i}_${"a".repeat(700)}` }
        }),
        makeMsg(i * 2, {
          role: "assistant",
          source: "self",
          content: { type: "assistant", text: `RECLAIM_A_${i}_${"b".repeat(700)}` }
        })
      );
    }
    mediumMessages.push(
      makeMsg(99, { role: "user", source: "user", content: { type: "text", text: "CURRENT_RECLAIM" } })
    );
    const baselineNoDigest = await packMessagesToContentBlocksWithMeta({
      messages: mediumMessages,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null,
      maxPromptBytes: 14_000
    });
    const failedDigestReclaimed = await packMessagesToContentBlocksWithMeta({
      messages: mediumMessages,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null,
      maxPromptBytes: 14_000,
      reserveOmittedDigestBytes: 8_000,
      summarizeOmittedHistory: async () => null
    });
    expect(failedDigestReclaimed.omittedHistoryDigestApplied).toBe(false);
    expect(failedDigestReclaimed.omittedHistoryCount).toBe(baselineNoDigest.omittedHistoryCount);
    expect(textOf(failedDigestReclaimed.blocks)).toBe(textOf(baselineNoDigest.blocks));

    await expect(
      packMessagesToContentBlocksWithMeta({
        messages: largeMessages,
        freshSession: true,
        supportsImages: true,
        imageDataDir: null,
        maxPromptBytes: 5_000,
        reserveOmittedDigestBytes: 1_500,
        summarizeOmittedHistory: async () => {
          throw new WakeCanceledError();
        }
      })
    ).rejects.toBeInstanceOf(WakeCanceledError);
  });

  test("summarizeOmittedAcpReplay records acp_replay_digest under compaction role, falls back across candidates, and skips agy on oversized input", async () => {
    env = freshStoresEnv();
    expect(agentRoleOf(ACP_REPLAY_DIGEST_PURPOSE, "manager")).toBe("compaction");
    expect(agentRoleWhere("compaction").params).toContain(ACP_REPLAY_DIGEST_PURPOSE);

    const thread = env.agentStore.getOrCreateThread("manager", null);
    let agyCalled = false;
    const failingPrimary = createMockLLM(
      [{ error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) }],
      { modelId: "fast-primary" }
    );
    const healthyBackup = createMockLLM(
      [{ text: "- Confirmed API rollout plan.\n- Pending verification on staging." }],
      { modelId: "fast-backup" }
    );

    const primaryRecorder = new AgentLlmCallRecorder({
      store: env.store,
      provider: "openai",
      providerName: "fast-a",
      model: "fast-primary",
      baseURL: "",
      apiMode: "streamText"
    });
    const backupRecorder = new AgentLlmCallRecorder({
      store: env.store,
      provider: "openai",
      providerName: "fast-b",
      model: "fast-backup",
      baseURL: "",
      apiMode: "streamText"
    });
    const agyRecorder = new AgentLlmCallRecorder({
      store: env.store,
      provider: "acp",
      providerType: "acp",
      providerName: "agy",
      model: "gemini-helium",
      baseURL: "",
      apiMode: "acp"
    });

    const pauses = new ModelPauses();
    const digest = await summarizeOmittedAcpReplay({
      threadId: thread.id,
      wakeId: "w_digest_1",
      threadScope: "manager",
      omittedCount: 12,
      // Exceeds AGY_SUMMARY_PROMPT_MAX_BYTES so agy ACP candidate is skipped when native exists.
      omittedText: `EARLY_DECISION_${"z".repeat(AGY_SUMMARY_PROMPT_MAX_BYTES + 10_000)}`,
      maxOutputBytes: 4_000,
      signal: new AbortController().signal,
      modelPauses: pauses,
      candidates: [
        {
          kind: "acp",
          provider: "acp",
          modelName: "gemini-helium",
          target: {
            provider: "acp",
            providerType: "acp",
            providerName: "agy",
            model: "gemini-helium",
            modelRef: "agy/gemini-helium",
            baseURL: "",
            apiKey: "",
            organizationId: "",
            reasoningEffort: "provider-default",
            supportsReasoning: true,
            serviceTier: "",
            acp: { preset: "agy", command: "agy", args: ["acp"] }
          },
          runner: {
            run: async () => {
              agyCalled = true;
              throw new Error("should not call agy for >180KB digest when native fallback exists");
            }
          },
          recorder: agyRecorder
        },
        {
          model: failingPrimary,
          provider: "openai",
          supportsReasoning: false,
          recorder: primaryRecorder
        },
        {
          model: healthyBackup,
          provider: "openai",
          supportsReasoning: false,
          recorder: backupRecorder
        }
      ]
    });

    expect(agyCalled).toBe(false);
    expect(digest?.text).toContain("Confirmed API rollout plan.");
    expect(digest?.truncated).toBe(false);

    const rows = env.store.db
      .query<{ purpose: string; model: string; status: string }, []>(
        "SELECT purpose, model, status FROM llm_calls WHERE purpose = 'acp_replay_digest' ORDER BY created_at"
      )
      .all();
    expect(rows.some((r) => r.model === "fast-backup" && r.status === "succeeded")).toBe(true);
    // Read-only pause mode must never pause fast-route models from digest helper failures.
    expect(pauses.blockedUntil("fast-a/fast-primary")).toBeNull();
  });

  test("summarizeOmittedAcpReplay fails open on timeout and propagates caller abort as WakeCanceledError", async () => {
    const slowModel = createScriptedStreamLLM([[{ type: "hang" }]]);

    const timedOut = await summarizeOmittedAcpReplay({
      threadId: "thr_timeout",
      wakeId: "w_t",
      omittedCount: 4,
      omittedText: "Earlier messages to digest",
      maxOutputBytes: 2_000,
      signal: new AbortController().signal,
      totalTimeoutMs: 60,
      idleTimeoutMs: 60,
      candidates: [{ model: slowModel, provider: "openai", supportsReasoning: false }]
    });
    expect(timedOut).toBeNull();

    // ACP candidate converting the internal deadline abort into WakeCanceledError must still fail open (not cancel wake).
    env = freshStoresEnv();
    const acpRecorder = new AgentLlmCallRecorder({
      store: env.store,
      provider: "acp",
      providerType: "acp",
      providerName: "droid",
      model: "fast-acp",
      baseURL: "",
      apiMode: "acp"
    });
    const acpDeadlineTimedOut = await summarizeOmittedAcpReplay({
      threadId: "thr_acp_deadline",
      wakeId: "w_acp_deadline",
      omittedCount: 6,
      omittedText: "Earlier ACP messages",
      maxOutputBytes: 2_000,
      signal: new AbortController().signal,
      totalTimeoutMs: 50,
      idleTimeoutMs: 50,
      candidates: [
        {
          kind: "acp",
          provider: "acp",
          modelName: "fast-acp",
          target: {
            provider: "acp",
            providerType: "acp",
            providerName: "droid",
            model: "fast-acp",
            modelRef: "droid/fast-acp",
            baseURL: "",
            apiKey: "",
            organizationId: "",
            reasoningEffort: "provider-default",
            supportsReasoning: true,
            serviceTier: "",
            acp: { preset: "droid", command: "droid", args: ["acp"] }
          },
          runner: {
            run: async ({ signal }) => {
              await new Promise<void>((_, reject) => {
                signal?.addEventListener("abort", () => reject(new WakeCanceledError()), { once: true });
              });
              throw new WakeCanceledError();
            }
          },
          recorder: acpRecorder
        }
      ]
    });
    expect(acpDeadlineTimedOut).toBeNull();

    // CJK-heavy omitted history must stay well inside a configured 32K context window.
    const cjkModel = createMockLLM([{ text: "- 已确认关键配置并验证接口。" }], { modelId: "fast-32k" });
    const cjkDigest = await summarizeOmittedAcpReplay({
      threadId: "thr_cjk",
      wakeId: "w_cjk",
      omittedCount: 20,
      omittedText: "用户要求保留关键配置并验证全部接口。".repeat(5_000),
      maxOutputBytes: 8_000,
      signal: new AbortController().signal,
      candidates: [
        {
          model: cjkModel,
          provider: "openai",
          supportsReasoning: false,
          contextWindowTokens: 32_768
        }
      ]
    });
    expect(cjkDigest?.text).toContain("已确认关键配置");
    expect(cjkDigest?.truncated).toBe(true);

    // Provider cut-off (`finishReason: "length"`) must also mark truncated=true.
    const cutoffModel = createMockLLM([{ text: "- Partial summary cut off", finishReason: "length" }], {
      modelId: "fast-cutoff"
    });
    const cutoffDigest = await summarizeOmittedAcpReplay({
      threadId: "thr_cutoff",
      wakeId: "w_cutoff",
      omittedCount: 5,
      omittedText: "Short omitted history that fits input easily.",
      maxOutputBytes: 4_000,
      signal: new AbortController().signal,
      candidates: [{ model: cutoffModel, provider: "openai", supportsReasoning: false }]
    });
    expect(cutoffDigest?.text).toContain("Partial summary cut off");
    expect(cutoffDigest?.truncated).toBe(true);

    // Non-stop endings (e.g. content-filter or stream closing without finish) must also mark truncated=true.
    const filteredModel = createMockLLM([{ text: "- Filtered partial summary", finishReason: "content-filter" }], {
      modelId: "fast-filtered"
    });
    const filteredDigest = await summarizeOmittedAcpReplay({
      threadId: "thr_filtered",
      wakeId: "w_filtered",
      omittedCount: 5,
      omittedText: "Short omitted history.",
      maxOutputBytes: 4_000,
      signal: new AbortController().signal,
      candidates: [{ model: filteredModel, provider: "openai", supportsReasoning: false }]
    });
    expect(filteredDigest?.text).toContain("Filtered partial summary");
    expect(filteredDigest?.truncated).toBe(true);
    const sentPrompt = cjkModel.streamCalls[0]!.prompt
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : m.content.map((p) => ("text" in p && typeof p.text === "string" ? p.text : "")).join("\n")
      )
      .join("\n");
    expect(estimateTextTokens(sentPrompt)).toBeLessThanOrEqual(32_768 - 2_000);

    // Retry backoffs (e.g. ENOTFOUND 2s/5s) must respect both the deadline and caller abort promptly.
    const dnsFailModel = createMockLLM([
      { error: Object.assign(new Error("getaddrinfo ENOTFOUND api.example.invalid"), { code: "ENOTFOUND" }) },
      { error: Object.assign(new Error("getaddrinfo ENOTFOUND api.example.invalid"), { code: "ENOTFOUND" }) }
    ]);
    const t0 = Date.now();
    const dnsTimedOut = await summarizeOmittedAcpReplay({
      threadId: "thr_dns_deadline",
      wakeId: "w_dns_deadline",
      omittedCount: 4,
      omittedText: "Earlier messages",
      maxOutputBytes: 2_000,
      signal: new AbortController().signal,
      totalTimeoutMs: 120,
      idleTimeoutMs: 120,
      candidates: [{ model: dnsFailModel, provider: "openai", supportsReasoning: false }]
    });
    expect(dnsTimedOut).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_000);

    const dnsFailModel2 = createMockLLM([
      { error: Object.assign(new Error("getaddrinfo ENOTFOUND api.example.invalid"), { code: "ENOTFOUND" }) },
      { error: Object.assign(new Error("getaddrinfo ENOTFOUND api.example.invalid"), { code: "ENOTFOUND" }) }
    ]);
    const dnsAbort = new AbortController();
    setTimeout(() => dnsAbort.abort(), 40);
    const t1 = Date.now();
    await expect(
      summarizeOmittedAcpReplay({
        threadId: "thr_dns_abort",
        wakeId: "w_dns_abort",
        omittedCount: 4,
        omittedText: "Earlier messages",
        maxOutputBytes: 2_000,
        signal: dnsAbort.signal,
        totalTimeoutMs: 5_000,
        idleTimeoutMs: 5_000,
        candidates: [{ model: dnsFailModel2, provider: "openai", supportsReasoning: false }]
      })
    ).rejects.toBeInstanceOf(WakeCanceledError);
    expect(Date.now() - t1).toBeLessThan(1_000);

    const slowModel2 = createScriptedStreamLLM([[{ type: "hang" }]]);
    const callerAbort = new AbortController();
    setTimeout(() => callerAbort.abort(), 30);
    await expect(
      summarizeOmittedAcpReplay({
        threadId: "thr_abort",
        wakeId: "w_a",
        omittedCount: 4,
        omittedText: "Earlier messages to digest",
        maxOutputBytes: 2_000,
        signal: callerAbort.signal,
        totalTimeoutMs: 5_000,
        idleTimeoutMs: 5_000,
        candidates: [{ model: slowModel2, provider: "openai", supportsReasoning: false }]
      })
    ).rejects.toBeInstanceOf(WakeCanceledError);
  });

  test("AcpTurnRunner injects fast omitted-replay digest on agy handoff without mutating SQLite and later compacts warm in place", async () => {
    env = freshStoresEnv();
    const sessionStore = new AcpSessionStore(env.store.db);
    const mcpServer = new MandateMcpServer();

    let nextSessionNum = 0;
    const prompts: Array<{ sessionId: string; text: string }> = [];
    const listeners = new Map<string, Set<(update: acp.SessionUpdate) => void>>();
    const fakeManaged = stub<ManagedAcpProcess>({
      config: { preset: "agy", command: "agy", args: ["acp"] },
      closed: false,
      initResult: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }
      }
    });

    const clientManager = stub<AcpClientManager>({
      ensureProcess: async () => fakeManaged,
      createSession: async () => {
        nextSessionNum += 1;
        return {
          sessionId: `agy_sess_${nextSessionNum}`,
          configOptions: [],
          availableModelIds: ["gemini-4-neon"],
          currentModelId: "gemini-4-neon",
          systemPromptApplied: true
        };
      },
      loadSession: async () => null,
      applyModelAndEffort: async () => ({ modelId: "gemini-4-neon", thoughtLevel: null }),
      subscribeSession: (_m, sessionId, cb) => {
        let set = listeners.get(sessionId);
        if (!set) {
          set = new Set();
          listeners.set(sessionId, set);
        }
        set.add(cb);
        return () => {
          set?.delete(cb);
        };
      },
      prompt: async (_m, sessionId, blocks) => {
        prompts.push({ sessionId, text: textOf(blocks) });
        const reply = prompts.length === 2 ? "## Summary\nAll good." : "Continuing now.";
        for (const cb of listeners.get(sessionId) ?? []) {
          cb({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply }
          });
        }
        return { stopReason: "end_turn" as const };
      },
      cancel: async () => {},
      terminateProcess: () => {}
    });

    const target: ResolvedProviderConfig = {
      provider: "acp",
      providerType: "acp",
      providerName: "agy",
      model: "gemini-4-neon",
      modelRef: "agy/gemini-4-neon",
      baseURL: "",
      apiKey: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      supportsReasoning: true,
      serviceTier: "",
      acp: { preset: "agy", command: "agy", args: ["acp"] }
    };

    const digestInputs: Array<{ count: number; maxOutputBytes: number }> = [];
    const runner = new AcpTurnRunner({
      agentStore: env.agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: stub<AgentSseEmitter>({ emit: () => {} }),
      buildSystemPrompt: () => "System prompt",
      buildToolScope: () => ({ kind: "manager", managerDir: process.cwd(), projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => stub<ToolDispatcher>({ dispatch: async () => ({ ok: true, result: null }) }),
      summarizeOmittedReplay: async ({ omittedMessages, maxOutputBytes }) => {
        digestInputs.push({ count: omittedMessages.length, maxOutputBytes });
        return "- Earlier turns finalized database schema migration v2 and verified rollback script.";
      },
      createCallRecorder: () =>
        new AgentLlmCallRecorder({
          store: env!.store,
          provider: "acp",
          providerType: "acp",
          providerName: "agy",
          model: "gemini-4-neon",
          baseURL: "",
          apiMode: "acp"
        })
    });

    const thread = env.agentStore.getOrCreateThread("manager", null);
    try {
      // Seed > 220 KB of prior history (exceeds both 140 KB replay cap and 180 KB agy cold compaction cliff).
      for (let i = 1; i <= 30; i++) {
        env.agentStore.appendMessage({
          threadId: thread.id,
          role: "user",
          source: "user",
          content: { type: "text", text: `PRIOR_USER_${i}_${"p".repeat(4_000)}` }
        });
        env.agentStore.appendMessage({
          threadId: thread.id,
          role: "assistant",
          source: "self",
          content: { type: "assistant", text: `PRIOR_ASST_${i}_${"q".repeat(4_000)}` }
        });
      }
      env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Hand off to agy and continue." }
      });
      const activeCountBefore = env.agentStore.getActiveMessages(thread.id).length;

      await runner.runTurn({
        threadId: thread.id,
        wakeId: "w_handoff",
        target,
        signal: new AbortController().signal
      });

      expect(digestInputs).toHaveLength(1);
      expect(digestInputs[0]!.count).toBeGreaterThan(0);
      expect(digestInputs[0]!.maxOutputBytes).toBeGreaterThanOrEqual(ACP_REPLAY_DIGEST_RESERVE_BYTES - 500);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]!.text).toContain("[Digest of earlier conversation history (");
      expect(prompts[0]!.text).toContain("database schema migration v2");
      expect(prompts[0]!.text).toContain("Hand off to agy and continue.");
      // SQLite active transcript was NOT compacted/mutated by the ephemeral replay digest
      // (only the assistant reply was appended).
      const activeAfterTurn = env.agentStore.getActiveMessages(thread.id);
      expect(activeAfterTurn.length).toBe(activeCountBefore + 1);
      expect(activeAfterTurn.some((m) => m.content.type === "summary")).toBe(false);
      // Persisted syncedDigest stays clean (no :runtime-lossy or :unbridged since digest bridged the prefix).
      const storedAfterHandoff = sessionStore.get(thread.id);
      expect(storedAfterHandoff?.syncedDigest?.includes(":runtime-lossy")).toBe(false);
      expect(storedAfterHandoff?.syncedDigest?.includes(":unbridged")).toBe(false);

      // Later compaction reuses the warm agy session in place (never hits 180 KB cold cliff).
      const compacted = await runner.compactSession({
        threadId: thread.id,
        target,
        compactPrompt: "Summarize the active conversation."
      });
      expect(compacted.summaryText).toContain("All good.");
      expect(prompts).toHaveLength(2);
      expect(prompts[1]!.sessionId).toBe(prompts[0]!.sessionId);
      expect(Buffer.byteLength(prompts[1]!.text, "utf8")).toBeLessThan(1_000);
    } finally {
      await runner.dispose();
      await mcpServer.dispose();
    }
  });

  test("AcpTurnRunner persists :unbridged and rebuilds cold for compaction when replay digest fails", async () => {
    env = freshStoresEnv();
    const sessionStore = new AcpSessionStore(env.store.db);
    const mcpServer = new MandateMcpServer();

    let nextSessionNum = 0;
    const prompts: Array<{ sessionId: string; text: string }> = [];
    const listeners = new Map<string, Set<(update: acp.SessionUpdate) => void>>();
    const fakeManaged = stub<ManagedAcpProcess>({
      config: { preset: "droid", command: "droid", args: ["acp"] },
      closed: false,
      initResult: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }
      }
    });

    const clientManager = stub<AcpClientManager>({
      ensureProcess: async () => fakeManaged,
      createSession: async () => {
        nextSessionNum += 1;
        return {
          sessionId: `droid_sess_${nextSessionNum}`,
          configOptions: [],
          availableModelIds: ["m1"],
          currentModelId: "m1",
          systemPromptApplied: true
        };
      },
      loadSession: async () => null,
      applyModelAndEffort: async () => ({ modelId: "m1", thoughtLevel: null }),
      subscribeSession: (_m, sessionId, cb) => {
        let set = listeners.get(sessionId);
        if (!set) {
          set = new Set();
          listeners.set(sessionId, set);
        }
        set.add(cb);
        return () => {
          set?.delete(cb);
        };
      },
      prompt: async (_m, sessionId, blocks) => {
        prompts.push({ sessionId, text: textOf(blocks) });
        for (const cb of listeners.get(sessionId) ?? []) {
          cb({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ok" }
          });
        }
        return { stopReason: "end_turn" as const };
      },
      cancel: async () => {},
      terminateProcess: () => {}
    });

    const target: ResolvedProviderConfig = {
      provider: "acp",
      providerType: "acp",
      providerName: "droid",
      model: "m1",
      modelRef: "droid/m1",
      baseURL: "",
      apiKey: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      supportsReasoning: true,
      serviceTier: "",
      acp: { preset: "droid", command: "droid", args: ["acp"] }
    };

    const runner = new AcpTurnRunner({
      agentStore: env.agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: stub<AgentSseEmitter>({ emit: () => {} }),
      buildSystemPrompt: () => "System prompt",
      buildToolScope: () => ({ kind: "manager", managerDir: process.cwd(), projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => stub<ToolDispatcher>({ dispatch: async () => ({ ok: true, result: null }) }),
      // Simulate fast digest failure: omitted prefix remains unbridged.
      summarizeOmittedReplay: async () => null,
      createCallRecorder: () =>
        new AgentLlmCallRecorder({
          store: env!.store,
          provider: "acp",
          providerType: "acp",
          providerName: "droid",
          model: "m1",
          baseURL: "",
          apiMode: "acp"
        })
    });

    const thread = env.agentStore.getOrCreateThread("manager", null);
    try {
      env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "CRITICAL_EARLY_REQUIREMENT_V7" }
      });
      for (let i = 1; i <= 25; i++) {
        env.agentStore.appendMessage({
          threadId: thread.id,
          role: "user",
          source: "user",
          content: { type: "text", text: `HIST_U_${i}_${"a".repeat(4_000)}` }
        });
        env.agentStore.appendMessage({
          threadId: thread.id,
          role: "assistant",
          source: "self",
          content: { type: "assistant", text: `HIST_A_${i}_${"b".repeat(4_000)}` }
        });
      }
      env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Continue." }
      });

      await runner.runTurn({
        threadId: thread.id,
        wakeId: "w_unbridged",
        target,
        signal: new AbortController().signal
      });
      expect(prompts[0]!.text).not.toContain("CRITICAL_EARLY_REQUIREMENT_V7");
      expect(sessionStore.get(thread.id)?.syncedDigest?.includes(":unbridged")).toBe(true);

      // Because omitted history was NOT bridged by a digest, compaction rebuilds cold so
      // CRITICAL_EARLY_REQUIREMENT_V7 is included in the summary.
      await runner.compactSession({
        threadId: thread.id,
        target,
        compactPrompt: "Summarize all requirements."
      });
      expect(prompts).toHaveLength(2);
      expect(prompts[1]!.sessionId).not.toBe(prompts[0]!.sessionId);
      expect(prompts[1]!.text).toContain("CRITICAL_EARLY_REQUIREMENT_V7");
    } finally {
      await runner.dispose();
      await mcpServer.dispose();
    }
  });

  test("AcpTurnRunner preserves :unbridged when digest input was truncated and handles legacy :lossy rows conservatively", async () => {
    env = freshStoresEnv();
    const sessionStore = new AcpSessionStore(env.store.db);
    const mcpServer = new MandateMcpServer();

    let nextSessionNum = 0;
    const prompts: Array<{ sessionId: string; text: string }> = [];
    const listeners = new Map<string, Set<(update: acp.SessionUpdate) => void>>();
    const fakeManaged = stub<ManagedAcpProcess>({
      config: { preset: "droid", command: "droid", args: ["acp"] },
      closed: false,
      initResult: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }
      }
    });

    const clientManager = stub<AcpClientManager>({
      ensureProcess: async () => fakeManaged,
      createSession: async () => {
        nextSessionNum += 1;
        return {
          sessionId: `compat_sess_${nextSessionNum}`,
          configOptions: [],
          availableModelIds: ["m1"],
          currentModelId: "m1",
          systemPromptApplied: true
        };
      },
      loadSession: async (_m, opts) => ({
        sessionId: opts.sessionId,
        configOptions: [],
        availableModelIds: ["m1"],
        currentModelId: "m1",
        systemPromptApplied: true
      }),
      applyModelAndEffort: async () => ({ modelId: "m1", thoughtLevel: null }),
      subscribeSession: (_m, sessionId, cb) => {
        let set = listeners.get(sessionId);
        if (!set) {
          set = new Set();
          listeners.set(sessionId, set);
        }
        set.add(cb);
        return () => {
          set?.delete(cb);
        };
      },
      prompt: async (_m, sessionId, blocks) => {
        prompts.push({ sessionId, text: textOf(blocks) });
        for (const cb of listeners.get(sessionId) ?? []) {
          cb({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ok" }
          });
        }
        return { stopReason: "end_turn" as const };
      },
      cancel: async () => {},
      terminateProcess: () => {}
    });

    const target: ResolvedProviderConfig = {
      provider: "acp",
      providerType: "acp",
      providerName: "droid",
      model: "m1",
      modelRef: "droid/m1",
      baseURL: "",
      apiKey: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      supportsReasoning: true,
      serviceTier: "",
      acp: { preset: "droid", command: "droid", args: ["acp"] }
    };

    const makeRunner = (truncated: boolean) =>
      new AcpTurnRunner({
        agentStore: env!.agentStore,
        sessionStore,
        clientManager,
        mcpServer,
        sse: stub<AgentSseEmitter>({ emit: () => {} }),
        buildSystemPrompt: () => "System prompt",
        buildToolScope: () => ({ kind: "manager", managerDir: process.cwd(), projectWorkingDirs: [] }),
        toolDefinitionsForThread: () => [],
        toolDispatcherForThread: () => stub<ToolDispatcher>({ dispatch: async () => ({ ok: true, result: null }) }),
        summarizeOmittedReplay: async () => ({
          text: "- Partial digest of truncated omitted history.",
          truncated
        }),
        createCallRecorder: () =>
          new AgentLlmCallRecorder({
            store: env!.store,
            provider: "acp",
            providerType: "acp",
            providerName: "droid",
            model: "m1",
            baseURL: "",
            apiMode: "acp"
          })
      });

    const thread = env.agentStore.getOrCreateThread("manager", null);
    const runner1 = makeRunner(true);
    const runner2 = makeRunner(false);
    try {
      env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "MIDDLE_REQUIREMENT_TRUNCATED_BY_SMALL_FAST_MODEL" }
      });
      for (let i = 1; i <= 25; i++) {
        env.agentStore.appendMessage({
          threadId: thread.id,
          role: "user",
          source: "user",
          content: { type: "text", text: `TRUNC_U_${i}_${"a".repeat(4_000)}` }
        });
        env.agentStore.appendMessage({
          threadId: thread.id,
          role: "assistant",
          source: "self",
          content: { type: "assistant", text: `TRUNC_A_${i}_${"b".repeat(4_000)}` }
        });
      }
      env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Continue." }
      });

      // 1. Truncated digest input still injects the partial digest for the turn,
      //    but persists :unbridged so compaction recovers full history.
      await runner1.runTurn({
        threadId: thread.id,
        wakeId: "w_trunc",
        target,
        signal: new AbortController().signal
      });
      expect(prompts[0]!.text).toContain("Partial digest of truncated omitted history.");
      const row = sessionStore.get(thread.id)!;
      expect(row.syncedDigest?.includes(":unbridged")).toBe(true);

      // 2. Simulate a pre-upgrade legacy `:lossy` persisted row in SQLite and resume on a fresh runner.
      sessionStore.updateSyncedSeq(
        thread.id,
        row.lastSyncedSeq,
        row.syncedDigest!.replace(":unbridged", ":lossy")
      );
      await runner1.dispose();

      // Compaction must treat the legacy `:lossy` row conservatively and rebuild cold.
      await runner2.compactSession({
        threadId: thread.id,
        target,
        compactPrompt: "Summarize full transcript."
      });
      expect(prompts).toHaveLength(2);
      expect(prompts[1]!.sessionId).not.toBe(prompts[0]!.sessionId);
      expect(prompts[1]!.text).toContain("MIDDLE_REQUIREMENT_TRUNCATED_BY_SMALL_FAST_MODEL");
    } finally {
      await runner1.dispose();
      await runner2.dispose();
      await mcpServer.dispose();
    }
  });
});
