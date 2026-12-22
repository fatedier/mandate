import { afterEach, describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { runCompression } from "../src/server/modules/agent/compression.js";
import {
  DEFAULT_ACP_REPLAY_MAX_BYTES,
  packMessagesToContentBlocks,
  packMessagesToContentBlocksWithMeta
} from "../src/server/modules/acp/acp-turn-helpers.js";
import { AcpImageUnsupportedError, AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { WakeLock } from "../src/server/modules/agent/wake-lock.js";
import { WakeScheduler, type ToolDispatcher } from "../src/server/modules/agent/wake-loop.js";
import { filterEligibleTurnCandidates } from "../src/server/modules/agent/wake-step-prompt.js";
import { resolveActiveAcpTarget } from "../src/server/runtime/agent-compression-planning.js";
import { AcpSessionStore } from "../src/server/modules/acp/acp-session-store.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import type { AcpClientManager, ManagedAcpProcess } from "../src/server/modules/acp/acp-client-manager.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";

function makeMsg(
  seq: number,
  partial: Omit<AgentMessage, "id" | "threadId" | "seq" | "sourceThreadId" | "wakeId" | "createdAt"> & {
    createdAt?: string;
  }
): AgentMessage {
  return {
    id: `msg_${seq}`,
    threadId: "thr_test",
    seq,
    role: partial.role,
    source: partial.source,
    sourceThreadId: null,
    wakeId: null,
    content: partial.content,
    createdAt: partial.createdAt ?? `2026-12-10T07:${String(seq % 60).padStart(2, "0")}:00.000Z`
  };
}

function textOf(blocks: Awaited<ReturnType<typeof packMessagesToContentBlocks>>): string {
  const first = blocks.find((b) => b.type === "text");
  return first?.type === "text" ? first.text : "";
}

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

function imageBlocksOf(blocks: Awaited<ReturnType<typeof packMessagesToContentBlocks>>) {
  return blocks.filter((b): b is Extract<acp.ContentBlock, { type: "image" }> => b.type === "image");
}

function makeImageAttachment(id: string, name: string) {
  return {
    type: "image" as const,
    id,
    name,
    mediaType: "image/png",
    data: TINY_PNG_BASE64,
    sizeBytes: Buffer.byteLength(TINY_PNG_BASE64, "base64")
  };
}

describe("packMessagesToContentBlocks (ACP handoff budget & hygiene)", () => {
  test("never drops or truncates the current user message even when it alone exceeds maxPromptBytes", async () => {
    const hugeCurrent = "LATEST_REQUEST_START_" + "中".repeat(2_000) + "_LATEST_REQUEST_END";
    const messages: AgentMessage[] = [
      makeMsg(1, {
        role: "user",
        source: "user",
        content: { type: "text", text: "Earlier user message" }
      }),
      makeMsg(2, {
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Earlier reply" }
      }),
      makeMsg(3, {
        role: "user",
        source: "user",
        content: { type: "text", text: hugeCurrent }
      })
    ];

    const blocks = await packMessagesToContentBlocks({
      messages,
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      maxPromptBytes: 3_000
    });
    const text = textOf(blocks);

    expect(text).toContain("LATEST_REQUEST_START_");
    expect(text).toContain("_LATEST_REQUEST_END");
    expect(text).not.toContain("Earlier user message");
    expect(DEFAULT_ACP_REPLAY_MAX_BYTES).toBeLessThan(192_000);
  });

  test("treats a compaction summary as a turn boundary so retained pre-summary images are not re-attached", async () => {
    const messages: AgentMessage[] = [
      makeMsg(10, {
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Remember this earlier screenshot for backlog",
          attachments: [makeImageAttachment("img_old", "old-card.png")]
        }
      }),
      makeMsg(20, {
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "Earlier backlog item was already recorded.",
          replacedRange: [1, 19],
          replacedCount: 18,
          compactedCount: 18,
          retained: [{ id: "msg_10" }]
        }
      }),
      makeMsg(21, {
        role: "user",
        source: "thread-notice",
        content: { type: "text", text: "[Thread notice] Release pipeline finished." }
      })
    ];

    const packed = await packMessagesToContentBlocksWithMeta({
      messages,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null,
      triggerMessageId: null
    });
    const text = textOf(packed.blocks);

    expect(imageBlocksOf(packed.blocks)).toHaveLength(0);
    // Already-summarized pre-summary retained images are omitted by design and
    // must not poison a clean post-compaction session as lossy.
    expect(packed.lossyReplay).toBe(false);
    expect(text).toContain("[Earlier image attachment omitted: old-card.png]");
    expect(text).toContain("[Conversation summary]");
    expect(text).toContain("[Thread notice] Release pipeline finished.");

    // A new image sent AFTER the summary is still attached while the pre-summary one stays omitted.
    const withNewImage = await packMessagesToContentBlocksWithMeta({
      messages: [
        ...messages,
        makeMsg(22, {
          role: "user",
          source: "user",
          content: {
            type: "text",
            text: "Check this new screenshot",
            attachments: [makeImageAttachment("img_new", "fresh.png")]
          }
        })
      ],
      freshSession: true,
      supportsImages: true,
      imageDataDir: null,
      triggerMessageId: "msg_22"
    });
    expect(imageBlocksOf(withNewImage.blocks)).toHaveLength(1);
    expect(textOf(withNewImage.blocks)).toContain("[Earlier image attachment omitted: old-card.png]");
    expect(textOf(withNewImage.blocks)).not.toContain("[Earlier image attachment omitted: fresh.png]");
  });

  test("preserves the triggering user message image when beforeModelCallHook compacts before reply", async () => {
    const messages: AgentMessage[] = [
      makeMsg(10, {
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Old screenshot from an earlier turn",
          attachments: [makeImageAttachment("img_old", "old.png")]
        }
      }),
      makeMsg(20, {
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Current turn screenshot compacted before reply",
          attachments: [makeImageAttachment("img_curr", "current.png")]
        }
      }),
      makeMsg(21, {
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "Summary up to seq 20.",
          replacedRange: [1, 20],
          replacedCount: 18,
          compactedCount: 18,
          retained: [{ id: "msg_10" }, { id: "msg_20" }]
        }
      })
    ];

    const packed = await packMessagesToContentBlocksWithMeta({
      messages,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null,
      triggerMessageId: "msg_20"
    });
    const text = textOf(packed.blocks);

    expect(imageBlocksOf(packed.blocks)).toHaveLength(1);
    expect(text).toContain("[Earlier image attachment omitted: old.png]");
    expect(text).not.toContain("[Earlier image attachment omitted: current.png]");
  });

  test("preserves earlier unanswered messages and images from a queued batch compacted before reply", async () => {
    const messages: AgentMessage[] = [
      makeMsg(10, {
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Old screenshot before assistant reply",
          attachments: [makeImageAttachment("img_old", "old.png")]
        }
      }),
      makeMsg(20, {
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "BATCH_SCREENSHOT_MSG",
          attachments: [makeImageAttachment("img_batch", "queued-shot.png")]
        }
      }),
      makeMsg(21, {
        role: "user",
        source: "user",
        content: { type: "text", text: "BATCH_FOLLOWUP_TEXT" }
      }),
      makeMsg(22, {
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "Summary recorded after assistant reply at seq 15.",
          replacedRange: [1, 21],
          replacedCount: 18,
          compactedCount: 18,
          retained: [{ id: "msg_10" }, { id: "msg_20" }, { id: "msg_21" }],
          lastCompletedTurnSeq: 15
        }
      })
    ];

    // flushIfIdle wakes on the last message in the batch (`msg_21`), yet `msg_20`
    // also arrived after the pre-compaction completed reply (seq 15).
    const packed = await packMessagesToContentBlocksWithMeta({
      messages,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null,
      triggerMessageId: "msg_21",
      maxPromptBytes: 1_200
    });
    const text = textOf(packed.blocks);

    expect(imageBlocksOf(packed.blocks)).toHaveLength(1);
    expect(text).toContain("[Earlier image attachment omitted: old.png]");
    expect(text).not.toContain("[Earlier image attachment omitted: queued-shot.png]");
    expect(text).toContain("BATCH_SCREENSHOT_MSG");
    expect(text).toContain("BATCH_FOLLOWUP_TEXT");
  });

  test("preserves a near-limit summary and retained message when runtime context alone pushes total over budget", async () => {
    // Conversation without runtime context fits within maxPromptBytes (2,000 bytes),
    // leaving <200 bytes of headroom; adding runtime context pushes total over 2,000.
    const maxPromptBytes = 2_000;
    const retainedText = "RETAINED_NEAR_LIMIT_MARKER";
    const triggerText = "POST_SUMMARY_NEAR_LIMIT_TRIGGER";
    const summaryText = `SUMMARY_NEAR_LIMIT_${"s".repeat(1_700)}`;
    const runtimeText = `[initial_context]\nRUNTIME_OVERFLOW_${"r".repeat(400)}`;
    const messages: AgentMessage[] = [
      makeMsg(1, { role: "user", source: "user", content: { type: "text", text: retainedText } }),
      makeMsg(2, {
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: summaryText,
          replacedRange: [1, 1],
          replacedCount: 1,
          compactedCount: 1,
          retained: [{ id: "msg_1" }]
        }
      }),
      makeMsg(3, { role: "user", source: "thread-notice", content: { type: "text", text: triggerText } }),
      makeMsg(4, {
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: runtimeText,
          metadata: { runtimeContextKind: "initial", runtimeContextMode: "compact" }
        }
      })
    ];

    const withoutRuntime = await packMessagesToContentBlocksWithMeta({
      messages: messages.slice(0, 3),
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      maxPromptBytes: Number.POSITIVE_INFINITY
    });
    const convBytes = Buffer.byteLength(textOf(withoutRuntime.blocks), "utf8");
    expect(convBytes).toBeGreaterThan(maxPromptBytes - 200);
    expect(convBytes).toBeLessThanOrEqual(maxPromptBytes);

    const packed = await packMessagesToContentBlocksWithMeta({
      messages,
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      maxPromptBytes
    });
    const text = textOf(packed.blocks);

    expect(packed.omittedHistoryCount).toBe(0);
    expect(packed.omittedInitialRuntime).toBe(true);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(maxPromptBytes);
    expect(text).toContain(retainedText);
    expect(text).toContain("SUMMARY_NEAR_LIMIT_");
    expect(text).toContain(triggerText);
    expect(text).not.toContain("RUNTIME_OVERFLOW_");

    // When older history MUST be omitted, use the exact omission notice cost (~159 bytes)
    // instead of a fixed 200-byte reserve so a summary that fits alongside the actual notice is kept.
    const buildWithHugeRetained = (summaryPad: number): AgentMessage[] => [
      makeMsg(1, { role: "user", source: "user", content: { type: "text", text: `HUGE_${"x".repeat(5_000)}` } }),
      makeMsg(2, {
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: `EXACT_NOTICE_SUMMARY_${"s".repeat(summaryPad)}`,
          replacedRange: [1, 1],
          replacedCount: 1,
          compactedCount: 1,
          retained: [{ id: "msg_1" }]
        }
      }),
      makeMsg(3, { role: "user", source: "thread-notice", content: { type: "text", text: triggerText } })
    ];
    // Measure overhead without padding so the summary + trigger + actual 1-message notice
    // lands at maxPromptBytes - 10 (would have been rejected by a fixed 200-byte reserve).
    const baseTight = await packMessagesToContentBlocksWithMeta({
      messages: buildWithHugeRetained(0),
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      maxPromptBytes
    });
    const exactPad = maxPromptBytes - Buffer.byteLength(textOf(baseTight.blocks), "utf8") - 10;
    const tightPacked = await packMessagesToContentBlocksWithMeta({
      messages: buildWithHugeRetained(exactPad),
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      maxPromptBytes
    });
    const tightText = textOf(tightPacked.blocks);
    expect(tightPacked.omittedHistoryCount).toBe(1);
    expect(tightText).toContain("EXACT_NOTICE_SUMMARY_");
    expect(tightText).toContain(triggerText);
    expect(Buffer.byteLength(tightText, "utf8")).toBe(maxPromptBytes - 10);
  });

  test("trims oversized pre-summary retained history before dropping the summary or post-summary trigger", async () => {
    const messages: AgentMessage[] = [
      makeMsg(1, {
        role: "user",
        source: "user",
        content: { type: "text", text: `RETAINED_HUGE_${"x".repeat(4_000)}` }
      }),
      makeMsg(2, {
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "COMPACTED_SUMMARY_MARKER",
          replacedRange: [1, 1],
          replacedCount: 1,
          compactedCount: 1,
          retained: [{ id: "msg_1" }]
        }
      }),
      makeMsg(3, {
        role: "user",
        source: "thread-notice",
        content: { type: "text", text: "POST_SUMMARY_TRIGGER_MARKER" }
      })
    ];

    const packed = await packMessagesToContentBlocksWithMeta({
      messages,
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      maxPromptBytes: 1_500
    });
    const text = textOf(packed.blocks);

    expect(packed.omittedHistoryCount).toBe(1);
    expect(text).not.toContain("RETAINED_HUGE_");
    expect(text).toContain("COMPACTED_SUMMARY_MARKER");
    expect(text).toContain("POST_SUMMARY_TRIGGER_MARKER");
  });

  test("omits answered images on warm external-turn catch-up while keeping current and interrupted tool-turn images", async () => {
    const answeredCatchup = await packMessagesToContentBlocksWithMeta({
      messages: [
        makeMsg(10, {
          role: "user",
          source: "user",
          content: {
            type: "text",
            text: "Handled by native model",
            attachments: [makeImageAttachment("img_ext", "external-old.png")]
          }
        }),
        makeMsg(11, {
          role: "assistant",
          source: "self",
          content: { type: "assistant", text: "Native model answered it." }
        }),
        makeMsg(12, {
          role: "user",
          source: "user",
          content: { type: "text", text: "Back to ACP, text-only follow-up" }
        })
      ],
      freshSession: false,
      catchingUpExternalTurn: true,
      supportsImages: true,
      imageDataDir: null
    });

    expect(imageBlocksOf(answeredCatchup.blocks)).toHaveLength(0);
    expect(answeredCatchup.lossyReplay).toBe(false);
    expect(textOf(answeredCatchup.blocks)).toContain("[Earlier image attachment omitted: external-old.png]");

    const interruptedCatchup = await packMessagesToContentBlocksWithMeta({
      messages: [
        makeMsg(20, {
          role: "user",
          source: "user",
          content: {
            type: "text",
            text: "Inspect this diagram",
            attachments: [makeImageAttachment("img_pending", "pending.png")]
          }
        }),
        makeMsg(21, {
          role: "assistant",
          source: "self",
          content: {
            type: "assistant",
            text: "Checking file",
            toolCalls: [{ toolCallId: "tc_1", toolName: "read", args: { path: "diagram.png" } }]
          }
        }),
        makeMsg(22, {
          role: "tool",
          source: "self",
          content: {
            type: "tool_result",
            toolCallId: "tc_1",
            toolName: "read",
            result: {
              type: "view_image_result",
              message: "Loaded diagram.png",
              image: {
                type: "image",
                id: "tool_img_1",
                name: "diagram.png",
                displayPath: "diagram.png",
                mediaType: "image/png",
                data: TINY_PNG_BASE64,
                sizeBytes: Buffer.byteLength(TINY_PNG_BASE64, "base64")
              }
            }
          }
        })
      ],
      freshSession: false,
      catchingUpExternalTurn: true,
      supportsImages: true,
      imageDataDir: null
    });

    expect(imageBlocksOf(interruptedCatchup.blocks)).toHaveLength(2);
    expect(textOf(interruptedCatchup.blocks)).not.toContain("[Earlier image attachment omitted:");
    expect(textOf(interruptedCatchup.blocks)).not.toContain("[Earlier tool image omitted:");
  });
});

describe("AcpTurnRunner multi-turn handoff consistency", () => {
  let env: StoresEnv | null = null;
  afterEach(() => {
    env?.cleanup();
    env = null;
  });

  function makeRunnerHarness(opts: {
    preset?: "droid" | "agy";
    supportsImage?: boolean;
    onPrompt?: (sessionId: string, promptIndex: number) => void;
  } = {}) {
    const preset = opts.preset ?? "droid";
    env = freshStoresEnv();
    const sessionStore = new AcpSessionStore(env.store.db);
    const mcpServer = new MandateMcpServer();
    let sessionSeq = 0;
    const prompts: Array<{ sessionId: string; text: string; imageCount: number }> = [];
    const listeners = new Map<string, Set<(update: acp.SessionUpdate) => void>>();

    const managed = stub<ManagedAcpProcess>({
      config: { preset, command: preset, args: ["acp"] },
      closed: false,
      initResult: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: opts.supportsImage ?? false } }
      }
    });

    const clientManager = stub<AcpClientManager>({
      ensureProcess: async () => managed,
      createSession: async () => ({
        sessionId: `sess_${++sessionSeq}`,
        configOptions: [],
        availableModelIds: ["m1"],
        currentModelId: "m1",
        systemPromptApplied: true
      }),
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
        const text = blocks
          .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n\n");
        const imageCount = blocks.filter((b) => b.type === "image").length;
        const promptIndex = prompts.length;
        prompts.push({ sessionId, text, imageCount });
        opts.onPrompt?.(sessionId, promptIndex);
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
      providerName: "prv_acp",
      model: "m1",
      modelRef: "prv_acp/m1",
      baseURL: "",
      apiKey: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      supportsReasoning: true,
      serviceTier: "",
      acp: { preset, command: preset, args: ["acp"] }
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
      createCallRecorder: () =>
        new AgentLlmCallRecorder({
          store: env!.store,
          provider: "acp",
          providerType: "acp",
          providerName: "prv_acp",
          model: "m1",
          baseURL: "",
          apiMode: "acp"
        })
    });

    const thread = env.agentStore.getOrCreateThread("manager", null);
    return { env, runner, mcpServer, thread, target, prompts };
  }

  test("does not send an orphaned runtime_context delta on a warm turn after its full baseline was omitted", async () => {
    const h = makeRunnerHarness({ preset: "droid" });
    try {
      // Turn 1: oversized full runtime_context baseline does not fit alongside history;
      // runner omits the baseline and records `runtimeBaselineMissing`.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: `[runtime_context]\nFULL_BASELINE_${"B".repeat(145_000)}`,
          metadata: { runtimeContextKind: "update", runtimeContextMode: "compact" }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "First turn ask" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w1",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[0]!.text).not.toContain("FULL_BASELINE_");
      expect(h.prompts[0]!.text).toContain("First turn ask");

      // Turn 2: a cumulative delta arrives against that omitted baseline; since
      // the baseline still cannot fit atomically, the delta must NOT be sent orphaned.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "[runtime_context update]\n+ ORPHAN_WARM_DELTA",
          metadata: { runtimeContextKind: "update", runtimeContextMode: "changes" }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Second turn ask" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w2",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]!.sessionId).toBe(h.prompts[0]!.sessionId);
      expect(h.prompts[1]!.text).toContain("Second turn ask");
      expect(h.prompts[1]!.text).not.toContain("ORPHAN_WARM_DELTA");

      // Turn 3: when a smaller full baseline + delta both fit, both are delivered
      // and clear `runtimeBaselineMissing` so Turn 4's warm delta delivers normally.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "[runtime_context]\nFIT_FULL_BASELINE",
          metadata: { runtimeContextKind: "update", runtimeContextMode: "compact" }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Third turn ask" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w3",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[2]!.text).toContain("FIT_FULL_BASELINE");

      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "[runtime_context update]\n+ VALID_WARM_DELTA",
          metadata: { runtimeContextKind: "update", runtimeContextMode: "changes" }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Fourth turn ask" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w4",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[3]!.text).toContain("VALID_WARM_DELTA");
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("compacts warm sessions in place even after Stage 1 tool compaction or omitted runtime baseline", async () => {
    // Case A: Stage 1 compacted older tool outputs (zero whole messages dropped).
    const h1 = makeRunnerHarness({ preset: "droid" });
    try {
      for (let i = 0; i < 50; i++) {
        h1.env.agentStore.appendMessage({
          threadId: h1.thread.id,
          role: "tool",
          source: "self",
          content: {
            type: "tool_result",
            toolCallId: `tc_${i}`,
            toolName: "bash",
            result: `TOOL_DETAIL_${i}_${"d".repeat(3_500)}_TAIL_MARKER_${i}`
          }
        });
      }
      h1.env.agentStore.appendMessage({
        threadId: h1.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Done." }
      });
      h1.env.agentStore.appendMessage({
        threadId: h1.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Next ask" }
      });

      await h1.runner.runTurn({
        threadId: h1.thread.id,
        wakeId: "w1",
        target: h1.target,
        signal: new AbortController().signal
      });
      expect(h1.prompts[0]!.text).not.toContain("TAIL_MARKER_0");

      await h1.runner.compactSession({
        threadId: h1.thread.id,
        target: h1.target,
        compactPrompt: "Summarize all details."
      });
      // Warm compaction reuses the live session in-place instead of discarding its cache.
      expect(h1.prompts[1]!.sessionId).toBe(h1.prompts[0]!.sessionId);
      expect(h1.prompts[1]!.text).toContain("Summarize all details.");
    } finally {
      await h1.runner.dispose();
      await h1.mcpServer.dispose();
      h1.env.cleanup();
      env = null;
    }

    // Case B: only an oversized runtime baseline was omitted (no conversation messages dropped).
    const h2 = makeRunnerHarness({ preset: "droid" });
    try {
      h2.env.agentStore.appendMessage({
        threadId: h2.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: `[runtime_context]\nOMITTED_BASELINE_${"r".repeat(145_000)}`,
          metadata: { runtimeContextKind: "update", runtimeContextMode: "compact" }
        }
      });
      h2.env.agentStore.appendMessage({
        threadId: h2.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Ask 1" }
      });
      await h2.runner.runTurn({
        threadId: h2.thread.id,
        wakeId: "w1",
        target: h2.target,
        signal: new AbortController().signal
      });
      expect(h2.prompts[0]!.text).not.toContain("OMITTED_BASELINE_");
      const storedAfterOmittedRuntime = new AcpSessionStore(h2.env.store.db).get(h2.thread.id);
      expect(storedAfterOmittedRuntime?.syncedDigest?.includes(":runtime-lossy")).toBe(true);
      expect(storedAfterOmittedRuntime?.syncedDigest?.includes(":unbridged")).toBe(false);

      h2.env.agentStore.appendMessage({
        threadId: h2.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "[runtime_context update]\n+ DELTA_FOR_COMPACTION",
          metadata: { runtimeContextKind: "update", runtimeContextMode: "changes" }
        }
      });
      await h2.runner.compactSession({
        threadId: h2.thread.id,
        target: h2.target,
        compactPrompt: "Summarize with baseline."
      });
      expect(h2.prompts[1]!.sessionId).toBe(h2.prompts[0]!.sessionId);
      expect(h2.prompts[1]!.text).toContain("Summarize with baseline.");
    } finally {
      await h2.runner.dispose();
      await h2.mcpServer.dispose();
    }
  });

  test("marks budget-dropped warm runtime updates for recovery on the next small turn while keeping warm compaction in place", async () => {
    // Sub-case A: dropped warm runtime update marks :lossy for runtime recovery, while compaction stays warm.
    const h1 = makeRunnerHarness({ preset: "droid" });
    try {
      h1.env.agentStore.appendMessage({
        threadId: h1.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "[runtime_context]\nWARM_BASELINE_OK",
          metadata: { runtimeContextKind: "update", runtimeContextMode: "compact" }
        }
      });
      h1.env.agentStore.appendMessage({
        threadId: h1.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Turn 1 ask" }
      });
      await h1.runner.runTurn({
        threadId: h1.thread.id,
        wakeId: "w1",
        target: h1.target,
        signal: new AbortController().signal
      });
      expect(h1.prompts[0]!.text).toContain("WARM_BASELINE_OK");

      // Turn 2: warm 60 KB runtime update + 90 KB user ask exceeds 140 KB; update is omitted.
      h1.env.agentStore.appendMessage({
        threadId: h1.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: `[runtime_context update]\n+ DROPPED_WARM_UPDATE_${"u".repeat(60_000)}`,
          metadata: { runtimeContextKind: "update", runtimeContextMode: "changes" }
        }
      });
      h1.env.agentStore.appendMessage({
        threadId: h1.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: `LARGE_WARM_ASK_${"q".repeat(90_000)}` }
      });
      await h1.runner.runTurn({
        threadId: h1.thread.id,
        wakeId: "w2",
        target: h1.target,
        signal: new AbortController().signal
      });
      expect(h1.prompts[1]!.sessionId).toBe(h1.prompts[0]!.sessionId);
      expect(h1.prompts[1]!.text).toContain("LARGE_WARM_ASK_");
      expect(h1.prompts[1]!.text).not.toContain("DROPPED_WARM_UPDATE_");
      expect(new AcpSessionStore(h1.env.store.db).get(h1.thread.id)?.syncedDigest?.includes(":runtime-lossy")).toBe(true);
      expect(new AcpSessionStore(h1.env.store.db).get(h1.thread.id)?.syncedDigest?.includes(":unbridged")).toBe(false);

      // Compaction reuses the warm session in place.
      await h1.runner.compactSession({
        threadId: h1.thread.id,
        target: h1.target,
        compactPrompt: "Summarize in place."
      });
      expect(h1.prompts[2]!.sessionId).toBe(h1.prompts[1]!.sessionId);
      expect(h1.prompts[2]!.text).toContain("Summarize in place.");
    } finally {
      await h1.runner.dispose();
      await h1.mcpServer.dispose();
      h1.env.cleanup();
      env = null;
    }

    // Sub-case B: a small warm follow-up turn recovers the dropped update once and stops resending.
    const h2 = makeRunnerHarness({ preset: "droid" });
    try {
      h2.env.agentStore.appendMessage({
        threadId: h2.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "[runtime_context]\nWARM_BASELINE_OK",
          metadata: { runtimeContextKind: "update", runtimeContextMode: "compact" }
        }
      });
      h2.env.agentStore.appendMessage({
        threadId: h2.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Turn 1 ask" }
      });
      await h2.runner.runTurn({
        threadId: h2.thread.id,
        wakeId: "w1",
        target: h2.target,
        signal: new AbortController().signal
      });

      h2.env.agentStore.appendMessage({
        threadId: h2.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: `[runtime_context update]\n+ RETRY_WARM_UPDATE_${"u".repeat(60_000)}`,
          metadata: { runtimeContextKind: "update", runtimeContextMode: "changes" }
        }
      });
      h2.env.agentStore.appendMessage({
        threadId: h2.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: `LARGE_WARM_ASK_${"q".repeat(90_000)}` }
      });
      await h2.runner.runTurn({
        threadId: h2.thread.id,
        wakeId: "w2",
        target: h2.target,
        signal: new AbortController().signal
      });
      expect(h2.prompts[1]!.text).not.toContain("RETRY_WARM_UPDATE_");

      // Turn 3: small ask with no new runtime-context delta recovers the dropped update.
      h2.env.agentStore.appendMessage({
        threadId: h2.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Small follow-up 3" }
      });
      await h2.runner.runTurn({
        threadId: h2.thread.id,
        wakeId: "w3",
        target: h2.target,
        signal: new AbortController().signal
      });
      expect(h2.prompts[2]!.sessionId).toBe(h2.prompts[1]!.sessionId);
      expect(h2.prompts[2]!.text).toContain("RETRY_WARM_UPDATE_");
      expect(h2.prompts[2]!.text).toContain("Small follow-up 3");

      // Turn 4: update is cleared and not resent.
      h2.env.agentStore.appendMessage({
        threadId: h2.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Small follow-up 4" }
      });
      await h2.runner.runTurn({
        threadId: h2.thread.id,
        wakeId: "w4",
        target: h2.target,
        signal: new AbortController().signal
      });
      expect(h2.prompts[3]!.text).not.toContain("RETRY_WARM_UPDATE_");
      expect(h2.prompts[3]!.text).toContain("Small follow-up 4");
    } finally {
      await h2.runner.dispose();
      await h2.mcpServer.dispose();
    }
  });

  test("warm session recovery carries forward an omitted section clear even after a subsequent compact snapshot was also omitted", async () => {
    const h = makeRunnerHarness({ preset: "droid" });
    try {
      // Turn 1: deliver initial state with Active workers + Attention.
      const initBlock = "<runtime_state>\n## Active workers\n- w1 working\n\n## Attention\n- w1 failed\n</runtime_state>";
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: `[initial_context]\n\n## Identity\n\n- Name: Atlas\n\n${initBlock}`,
          metadata: {
            runtimeContextKind: "initial",
            runtimeContextMode: "compact",
            runtimeStateBody: initBlock,
            runtimeSections: [
              { key: "workers", heading: "## Active workers", body: "- w1 working" },
              { key: "attention", heading: "## Attention", body: "- w1 failed" }
            ]
          }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Turn 1" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w1",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[0]!.text).toContain("## Attention\n- w1 failed");

      // Turn 2: attention clears, but a 145 KB user ask forces the clear out of budget.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "<runtime_state>\n## Attention\n(none)\n</runtime_state>",
          metadata: {
            runtimeContextKind: "update",
            runtimeContextMode: "sections",
            runtimeSections: [{ key: "attention", heading: "## Attention", body: null }]
          }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: `Turn 2 huge ${"a".repeat(145_000)}` }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w2",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[1]!.text).not.toContain("## Attention\n(none)");

      // Turn 3: a newer compact snapshot (workers only) arrives, also forced out of budget.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "<runtime_state>\n## Active workers\n- w1 recovered\n</runtime_state>",
          metadata: {
            runtimeContextKind: "update",
            runtimeContextMode: "compact",
            runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 recovered" }]
          }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: `Turn 3 huge ${"b".repeat(145_000)}` }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w3",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[2]!.text).not.toContain("- w1 recovered");

      // Turn 4: small ask recovers BOTH the newer compact workers snapshot AND the missed Attention (none) clear.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Turn 4 small" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w4",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[3]!.sessionId).toBe(h.prompts[0]!.sessionId);
      expect(h.prompts[3]!.text).toContain("<runtime_state>\n## Active workers\n- w1 recovered\n\n## Attention\n(none)\n</runtime_state>");

      // Turn 5: after recovery delivered both, Turn 5 does not resend them.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Turn 5 small" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w5",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[4]!.text).not.toContain("## Attention\n(none)");
      expect(h.prompts[4]!.text).not.toContain("- w1 recovered");
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("retries omitted static initial_context on the next warm turn when merged section state fit but initial_context did not", async () => {
    const h = makeRunnerHarness({ preset: "droid" });
    try {
      const initState = "<runtime_state>\n## Threads\n- Alpha · working\n</runtime_state>";
      // Static initial_context is ~90 KB; combined with a ~60 KB user ask on Turn 1,
      // the small merged <runtime_state> fits in the 140 KB budget while initial_context is dropped.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: `[initial_context]\n\n## Available skills\nINITIAL_SKILLS_MARKER_${"s".repeat(90_000)}\n\n${initState}`,
          metadata: {
            runtimeContextKind: "initial",
            runtimeContextMode: "compact",
            runtimeStateBody: initState,
            runtimeSections: [{ key: "threads", heading: "## Threads", body: "- Alpha · working" }]
          }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "<runtime_state>\n## Threads\n- Alpha · idle\n</runtime_state>",
          metadata: {
            runtimeContextKind: "update",
            runtimeContextMode: "sections",
            runtimeSections: [{ key: "threads", heading: "## Threads", body: "- Alpha · idle" }]
          }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: `Big Turn 1 ask ${"q".repeat(60_000)}` }
      });

      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w1",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[0]!.text).toContain("- Alpha · idle");
      expect(h.prompts[0]!.text).not.toContain("INITIAL_SKILLS_MARKER_");

      // Turn 2: a newer compact snapshot arrives alongside a small ask; omitted
      // static initial_context must STILL be recovered (stripped of stale state)
      // rather than suppressed by the newer dynamic snapshot.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "<runtime_state>\n## Threads\n- Alpha · done\n</runtime_state>",
          metadata: {
            runtimeContextKind: "update",
            runtimeContextMode: "compact",
            runtimeSections: [{ key: "threads", heading: "## Threads", body: "- Alpha · done" }]
          }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Small Turn 2 ask" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w2",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[1]!.sessionId).toBe(h.prompts[0]!.sessionId);
      expect(h.prompts[1]!.text).toContain("INITIAL_SKILLS_MARKER_");
      expect(h.prompts[1]!.text).toContain("- Alpha · done");
      expect(h.prompts[1]!.text).not.toContain("- Alpha · working");

      // Turn 3: once delivered, initial_context is not resent.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Small Turn 3 ask" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w3",
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[2]!.text).not.toContain("INITIAL_SKILLS_MARKER_");
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("does not re-attach a retained pre-compaction user image on the first ACP turn after compaction", async () => {
    const h = makeRunnerHarness({ preset: "droid", supportsImage: true });
    try {
      const oldImageMsg = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Remember this earlier screenshot for later",
          attachments: [makeImageAttachment("img_s4", "s4-card.png")]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Recorded in backlog." }
      });
      // Simulate idle compaction hiding the assistant reply while retaining oldImageMsg.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "Backlog item S4 already recorded; no open user image.",
          replacedRange: [1, 2],
          replacedCount: 1,
          compactedCount: 1,
          retained: [{ id: oldImageMsg.id }]
        }
      });
      h.runner.invalidateSession(h.thread.id);
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "thread-notice",
        content: { type: "text", text: "[Thread notice] Release thread stopped." }
      });
      const wake = h.env.agentStore.createWake({
        threadId: h.thread.id,
        reason: "thread-notice",
        triggerMessageId: null
      });

      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: wake.id,
        target: h.target,
        signal: new AbortController().signal
      });

      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]!.imageCount).toBe(0);
      expect(h.prompts[0]!.text).toContain("[Earlier image attachment omitted: s4-card.png]");
      expect(h.prompts[0]!.text).toContain("[Thread notice] Release thread stopped.");
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("runCompression records lastCompletedTurnSeq so a queued screenshot+text batch keeps its new image across beforeModelCallHook compaction", async () => {
    const h = makeRunnerHarness({ preset: "droid", supportsImage: true });
    try {
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Old turn with old screenshot",
          attachments: [makeImageAttachment("img_old_e2e", "old-e2e.png")]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Handled the old screenshot." }
      });
      // Queued batch flushed before compaction: screenshot first, text follow-up second.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "New screenshot in queued batch",
          attachments: [makeImageAttachment("img_new_e2e", "new-batch.png")]
        }
      });
      const lastBatchMsg = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Explain the screenshot above" }
      });

      const compacted = await runCompression(
        {
          agentStore: h.env.agentStore,
          summarizer: async () => ({ summaryText: "Compacted before reply." }),
          cursors: { resetThread() {} },
          thresholdTokens: 80_000
        },
        h.thread.id
      );
      expect(compacted).not.toBeNull();
      h.runner.invalidateSession(h.thread.id);

      const wake = h.env.agentStore.createWake({
        threadId: h.thread.id,
        reason: "user",
        triggerMessageId: lastBatchMsg.id
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: wake.id,
        target: h.target,
        signal: new AbortController().signal
      });

      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]!.imageCount).toBe(1);
      expect(h.prompts[0]!.text).toContain("[Earlier image attachment omitted: old-e2e.png]");
      expect(h.prompts[0]!.text).not.toContain("[Earlier image attachment omitted: new-batch.png]");
      expect(h.prompts[0]!.text).toContain("New screenshot in queued batch");
      expect(h.prompts[0]!.text).toContain("Explain the screenshot above");
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("repeated compaction mid-turn carries forward lastCompletedTurnSeq and triggerless in-wake compaction keeps newly drained images", async () => {
    const h = makeRunnerHarness({ preset: "droid", supportsImage: true });
    try {
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Answered turn with old image",
          attachments: [makeImageAttachment("img_old_r2", "old-r2.png")]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Handled earlier." }
      });

      // Triggerless recovery wake drains a queued screenshot + follow-up text in preStepHook.
      const wake = h.env.agentStore.createWake({
        threadId: h.thread.id,
        reason: "user",
        triggerMessageId: null
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Drained screenshot",
          attachments: [makeImageAttachment("img_drained_r2", "drained-r2.png")]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Please inspect the drained screenshot" }
      });

      // Compaction 1 runs inside `wake`.
      const first = await runCompression(
        {
          agentStore: h.env.agentStore,
          summarizer: async () => ({ summaryText: "First in-wake compaction." }),
          cursors: { resetThread() {} },
          thresholdTokens: 80_000,
          wakeId: wake.id
        },
        h.thread.id
      );
      expect(first).not.toBeNull();

      // Mid-turn tool call + large tool output triggers Compaction 2 before assistant finishes.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        wakeId: wake.id,
        content: {
          type: "assistant",
          toolCalls: [{ toolCallId: "tc_r2", toolName: "bash", args: { command: "ls" } }]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "tool",
        source: "self",
        wakeId: wake.id,
        content: {
          type: "tool_result",
          toolCallId: "tc_r2",
          toolName: "bash",
          result: "output ".repeat(500)
        }
      });
      const second = await runCompression(
        {
          agentStore: h.env.agentStore,
          summarizer: async () => ({ summaryText: "Second in-wake compaction." }),
          cursors: { resetThread() {} },
          thresholdTokens: 80_000,
          wakeId: wake.id
        },
        h.thread.id
      );
      expect(second).not.toBeNull();
      h.runner.invalidateSession(h.thread.id);

      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: wake.id,
        target: h.target,
        signal: new AbortController().signal
      });

      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]!.imageCount).toBe(1);
      expect(h.prompts[0]!.text).toContain("[Earlier image attachment omitted: old-r2.png]");
      expect(h.prompts[0]!.text).not.toContain("[Earlier image attachment omitted: drained-r2.png]");
      expect(h.prompts[0]!.text).toContain("Drained screenshot");
      expect(h.prompts[0]!.text).toContain("Please inspect the drained screenshot");
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("does not resurrect a prior canceled wake screenshot when a later wake recompacts", async () => {
    const h = makeRunnerHarness({ preset: "droid", supportsImage: true });
    try {
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Earlier conversation" }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Earlier reply." }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Canceled screenshot ask",
          attachments: [makeImageAttachment("img_cancel_a", "canceled-a.png")]
        }
      });
      const wakeA = h.env.agentStore.createWake({ threadId: h.thread.id, reason: "user", triggerMessageId: null });
      const compA = await runCompression(
        {
          agentStore: h.env.agentStore,
          summarizer: async () => ({ summaryText: "Compacted in Wake A." }),
          cursors: { resetThread() {} },
          thresholdTokens: 80_000,
          wakeId: wakeA.id
        },
        h.thread.id
      );
      expect(compA).not.toBeNull();
      h.env.agentStore.finishWake(wakeA.id, "canceled", "user stopped");

      const followUp = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Unrelated follow-up text" }
      });
      const wakeB = h.env.agentStore.createWake({
        threadId: h.thread.id,
        reason: "user",
        triggerMessageId: followUp.id
      });
      const compB = await runCompression(
        {
          agentStore: h.env.agentStore,
          summarizer: async () => ({ summaryText: "Recompacted in Wake B." }),
          cursors: { resetThread() {} },
          thresholdTokens: 80_000,
          wakeId: wakeB.id
        },
        h.thread.id
      );
      expect(compB).not.toBeNull();
      h.runner.invalidateSession(h.thread.id);

      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: wakeB.id,
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[0]!.imageCount).toBe(0);
      expect(h.prompts[0]!.text).toContain("[Earlier image attachment omitted: canceled-a.png]");
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("stale interleaved minPendingSeq expires across a canceled compaction summary and subsequent recompaction", async () => {
    let interleavedDuringFirstPrompt = false;
    let storeRef: StoresEnv["agentStore"] | null = null;
    let threadIdRef = "";
    const h = makeRunnerHarness({
      preset: "droid",
      supportsImage: true,
      onPrompt: (_sessionId, promptIndex) => {
        if (promptIndex === 0 && !interleavedDuringFirstPrompt && storeRef) {
          interleavedDuringFirstPrompt = true;
          // Interleave a voice/text message while Turn 1 is in flight so
          // `unconsumedInterleavedSeq` is recorded when Turn 1 writes its reply.
          storeRef.appendMessage({
            threadId: threadIdRef,
            role: "user",
            source: "user",
            content: { type: "text", text: "Interleaved voice note during Turn 1" }
          });
        }
      }
    });
    storeRef = h.env.agentStore;
    threadIdRef = h.thread.id;
    try {
      const turn1User = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Initial question" }
      });
      const wake0 = h.env.agentStore.createWake({
        threadId: h.thread.id,
        reason: "user",
        triggerMessageId: turn1User.id
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: wake0.id,
        target: h.target,
        signal: new AbortController().signal
      });
      h.env.agentStore.finishWake(wake0.id, "finished");

      // Wake A compacts a screenshot request and is canceled before completing ACP replay,
      // leaving the earlier interleaved marker behind in memory.
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Canceled screenshot ask after interleave",
          attachments: [makeImageAttachment("img_interleave_cancel", "interleave-canceled.png")]
        }
      });
      const wakeA = h.env.agentStore.createWake({
        threadId: h.thread.id,
        reason: "user",
        triggerMessageId: null
      });
      const compA = await runCompression(
        {
          agentStore: h.env.agentStore,
          summarizer: async () => ({ summaryText: "Compacted in Wake A before cancel." }),
          cursors: { resetThread() {} },
          thresholdTokens: 80_000,
          wakeId: wakeA.id
        },
        h.thread.id
      );
      expect(compA).not.toBeNull();
      h.env.agentStore.finishWake(wakeA.id, "canceled", "user stopped");

      // Wake B sends an unrelated text follow-up and also recompacts in-wake.
      // Neither the direct closed summary nor the recompacted summary may resurrect
      // Wake A's canceled screenshot via the stale interleaved marker.
      const followUp = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Fresh text-only follow-up" }
      });
      const wakeB = h.env.agentStore.createWake({
        threadId: h.thread.id,
        reason: "user",
        triggerMessageId: followUp.id
      });
      const compB = await runCompression(
        {
          agentStore: h.env.agentStore,
          summarizer: async () => ({ summaryText: "Recompacted in Wake B." }),
          cursors: { resetThread() {} },
          thresholdTokens: 80_000,
          wakeId: wakeB.id
        },
        h.thread.id
      );
      expect(compB).not.toBeNull();
      h.runner.invalidateSession(h.thread.id);

      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: wakeB.id,
        target: h.target,
        signal: new AbortController().signal
      });
      expect(h.prompts[1]!.imageCount).toBe(0);
      expect(h.prompts[1]!.text).toContain("[Earlier image attachment omitted: interleave-canceled.png]");
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("Stage 2 omission notice never exceeds maxPromptBytes and preserves summary when notice cannot fit", async () => {
    const summaryText = "SUMMARY_KEEP_ME_UNDER_TIGHT_BUDGET";
    const buildMessages = (askLen: number): AgentMessage[] => [
      makeMsg(1, {
        role: "user",
        source: "user",
        content: { type: "text", text: `Earlier message ${"x".repeat(400)}` }
      }),
      makeMsg(2, {
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: summaryText,
          replacedRange: [1, 1],
          replacedCount: 1,
          compactedCount: 1,
          retained: []
        }
      }),
      makeMsg(3, {
        role: "user",
        source: "user",
        content: { type: "text", text: `Current ask ${"y".repeat(askLen)}` }
      })
    ];

    const maxPromptBytes = 2_000;
    // Subcase A: mandatory content leaves room for the summary (~100 B), not for the ~193 B notice.
    const packedWithSummary = await packMessagesToContentBlocksWithMeta({
      messages: buildMessages(1_780),
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      maxPromptBytes
    });
    const textA = packedWithSummary.blocks
      .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
    expect(Buffer.byteLength(textA, "utf8")).toBeLessThanOrEqual(maxPromptBytes);
    expect(textA).toContain(summaryText);
    expect(packedWithSummary.omittedHistoryCount).toBe(1);
    expect(packedWithSummary.lossyReplay).toBe(true);

    // Subcase B: mandatory content leaves too little room for either summary or notice.
    const packedMandatoryOnly = await packMessagesToContentBlocksWithMeta({
      messages: buildMessages(1_880),
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      maxPromptBytes
    });
    const textB = packedMandatoryOnly.blocks
      .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
    expect(Buffer.byteLength(textB, "utf8")).toBeLessThanOrEqual(maxPromptBytes);
    expect(packedMandatoryOnly.omittedHistoryCount).toBe(2);
    expect(packedMandatoryOnly.lossyReplay).toBe(true);
  });

  test("image-incompatible ACP accepts post-compaction text follow-up with retained historical image but rejects live image", async () => {
    const h = makeRunnerHarness({ preset: "droid", supportsImage: false });
    try {
      const oldImageMsg = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Old screenshot from prior turn",
          attachments: [makeImageAttachment("img_hist_noimg", "old-hist.png")]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Handled earlier." }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "Prior turn completed.",
          replacedRange: [1, 2],
          replacedCount: 1,
          compactedCount: 1,
          retained: [{ id: oldImageMsg.id }]
        }
      });
      const textFollowUp = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Text-only follow-up after compaction" }
      });
      const wakeText = h.env.agentStore.createWake({
        threadId: h.thread.id,
        reason: "user",
        triggerMessageId: textFollowUp.id
      });

      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: wakeText.id,
        target: h.target,
        signal: new AbortController().signal,
        requireImageSupport: true
      });
      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]!.imageCount).toBe(0);

      // A live image in the next turn must still reject with AcpImageUnsupportedError.
      const liveImageMsg = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Inspect this new screenshot",
          attachments: [makeImageAttachment("img_live_noimg", "live.png")]
        }
      });
      const wakeImg = h.env.agentStore.createWake({
        threadId: h.thread.id,
        reason: "user",
        triggerMessageId: liveImageMsg.id
      });
      await expect(
        h.runner.runTurn({
          threadId: h.thread.id,
          wakeId: wakeImg.id,
          target: h.target,
          signal: new AbortController().signal,
          requireImageSupport: true
        })
      ).rejects.toBeInstanceOf(AcpImageUnsupportedError);
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("omitting already-answered historical images does not mark lossyReplay, while supportsImages=false marks eligible images lossy", async () => {
    const answeredUserHistory: AgentMessage[] = [
      makeMsg(1, {
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Earlier screenshot",
          attachments: [makeImageAttachment("img_lossy_u", "lossy-user.png")]
        }
      }),
      makeMsg(2, {
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Done." }
      }),
      makeMsg(3, {
        role: "user",
        source: "user",
        content: { type: "text", text: "Follow-up text" }
      })
    ];
    // Neither vision-capable nor non-vision replays mark already-answered historical images lossy.
    const visionHistUser = await packMessagesToContentBlocksWithMeta({
      messages: answeredUserHistory,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null
    });
    expect(visionHistUser.lossyReplay).toBe(false);
    expect(visionHistUser.hasEligibleImages).toBe(false);

    const noVisionHistUser = await packMessagesToContentBlocksWithMeta({
      messages: answeredUserHistory,
      freshSession: true,
      supportsImages: false,
      imageDataDir: null
    });
    expect(noVisionHistUser.lossyReplay).toBe(false);
    expect(noVisionHistUser.hasEligibleImages).toBe(false);

    const answeredToolHistory: AgentMessage[] = [
      makeMsg(1, {
        role: "tool",
        source: "self",
        content: {
          type: "tool_result",
          toolCallId: "tc_1",
          toolName: "view_image",
          result: {
            type: "view_image_result",
            message: "Loaded chart.png",
            image: {
              ...makeImageAttachment("img_lossy_t", "chart.png"),
              displayPath: "/tmp/chart.png"
            }
          }
        }
      }),
      makeMsg(2, {
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Done." }
      }),
      makeMsg(3, {
        role: "user",
        source: "user",
        content: { type: "text", text: "Follow-up text" }
      })
    ];
    const visionHistTool = await packMessagesToContentBlocksWithMeta({
      messages: answeredToolHistory,
      freshSession: true,
      supportsImages: true,
      imageDataDir: null
    });
    expect(visionHistTool.lossyReplay).toBe(false);
    expect(visionHistTool.hasEligibleImages).toBe(false);

    const noVisionHistTool = await packMessagesToContentBlocksWithMeta({
      messages: answeredToolHistory,
      freshSession: true,
      supportsImages: false,
      imageDataDir: null
    });
    expect(noVisionHistTool.lossyReplay).toBe(false);
    expect(noVisionHistTool.hasEligibleImages).toBe(false);

    // An unanswered current-turn user or tool image omitted because supportsImages=false IS lossy.
    const currentUserImg = await packMessagesToContentBlocksWithMeta({
      messages: [
        makeMsg(1, {
          role: "user",
          source: "user",
          content: {
            type: "text",
            text: "Inspect this new screenshot",
            attachments: [makeImageAttachment("img_curr_u", "curr-user.png")]
          }
        })
      ],
      freshSession: true,
      supportsImages: false,
      imageDataDir: null
    });
    expect(currentUserImg.lossyReplay).toBe(true);
    expect(currentUserImg.hasEligibleImages).toBe(true);

    const currentToolImg = await packMessagesToContentBlocksWithMeta({
      messages: [
        makeMsg(1, {
          role: "user",
          source: "user",
          content: { type: "text", text: "Check chart" }
        }),
        makeMsg(2, {
          role: "tool",
          source: "self",
          content: {
            type: "tool_result",
            toolCallId: "tc_curr",
            toolName: "view_image",
            result: {
              type: "view_image_result",
              message: "Loaded chart.png",
              image: {
                ...makeImageAttachment("img_curr_t", "curr-chart.png"),
                displayPath: "/tmp/curr-chart.png"
              }
            }
          }
        })
      ],
      freshSession: true,
      supportsImages: false,
      imageDataDir: null
    });
    expect(currentToolImg.lossyReplay).toBe(true);
    expect(currentToolImg.hasEligibleImages).toBe(true);

    // End-to-end: fresh replay after an already-answered post-summary screenshot stays clean
    // (no :lossy) and compacts in-place on the warm session without a cold rebuild.
    const h = makeRunnerHarness({ preset: "droid" });
    try {
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Screenshot from earlier active turn",
          attachments: [makeImageAttachment("img_post_cmp", "post-cmp.png")]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "I inspected post-cmp.png and noted the findings." }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Continue with the next step." }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w_answered_img_1",
        target: h.target,
        signal: new AbortController().signal
      });
      const storedAfterReplay = new AcpSessionStore(h.env.store.db).get(h.thread.id);
      expect(storedAfterReplay?.syncedDigest?.includes(":lossy")).toBe(false);

      await h.runner.compactSession({
        threadId: h.thread.id,
        target: h.target,
        compactPrompt: "Summarize in place."
      });
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]!.sessionId).toBe(h.prompts[0]!.sessionId);
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("superseded or merged runtime-context deduplication does not mark a clean replay lossy", async () => {
    // 1. Cold replay where an earlier sections update precedes a newer full [initial_context].
    const coldSuperseded = await packMessagesToContentBlocksWithMeta({
      messages: [
        makeMsg(1, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: "<runtime_state>\n## Active workers\n- w1 working\n</runtime_state>",
            metadata: {
              runtimeContextKind: "update",
              runtimeContextMode: "sections",
              runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 working" }]
            }
          }
        }),
        makeMsg(2, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: "[initial_context]\n\n## Identity\n- Name: Nova\n\n<runtime_state>\n## Active workers\n- w1 done\n</runtime_state>",
            metadata: {
              runtimeContextKind: "initial",
              runtimeContextMode: "compact",
              runtimeStateBody: "<runtime_state>\n## Active workers\n- w1 done\n</runtime_state>",
              runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 done" }]
            }
          }
        }),
        makeMsg(3, {
          role: "user",
          source: "user",
          content: { type: "text", text: "Continue" }
        })
      ],
      freshSession: true,
      supportsImages: true,
      imageDataDir: null
    });
    expect(coldSuperseded.lossyReplay).toBe(false);
    expect(textOf(coldSuperseded.blocks)).toContain("- w1 done");
    expect(textOf(coldSuperseded.blocks)).not.toContain("- w1 working");

    // 2. Warm replay merging two queued sections updates into one <runtime_state> block.
    const warmMerged = await packMessagesToContentBlocksWithMeta({
      messages: [
        makeMsg(10, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: "<runtime_state>\n## Active workers\n- w1 working\n</runtime_state>",
            metadata: {
              runtimeContextKind: "update",
              runtimeContextMode: "sections",
              runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 working" }]
            }
          }
        }),
        makeMsg(11, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: "<runtime_state>\n## Active workers\n- w1 done\n</runtime_state>",
            metadata: {
              runtimeContextKind: "update",
              runtimeContextMode: "sections",
              runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 done" }]
            }
          }
        }),
        makeMsg(12, {
          role: "user",
          source: "user",
          content: { type: "text", text: "Status?" }
        })
      ],
      freshSession: false,
      supportsImages: true,
      imageDataDir: null
    });
    expect(warmMerged.lossyReplay).toBe(false);
    expect(textOf(warmMerged.blocks)).toContain("- w1 done");
    expect(textOf(warmMerged.blocks)).not.toContain("- w1 working");

    // 3. End-to-end: a fresh post-compaction session with retained pre-summary image +
    //    superseded runtime-context stays clean (no :lossy) and compacts in-place warm.
    const h = makeRunnerHarness({ preset: "droid" });
    try {
      const oldImg = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Old screenshot before compaction",
          attachments: [makeImageAttachment("img_pre_cmp", "pre-cmp.png")]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Answered earlier." }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "Earlier work summarized.",
          replacedRange: [1, 2],
          replacedCount: 1,
          compactedCount: 1,
          retained: [{ id: oldImg.id }]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "<runtime_state>\n## Active workers\n- stale\n</runtime_state>",
          metadata: {
            runtimeContextKind: "update",
            runtimeContextMode: "sections",
            runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- stale" }]
          }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "runtime-context",
        content: {
          type: "text",
          text: "[initial_context]\n\n## Identity\n- Name: Nova\n\n<runtime_state>\n## Active workers\n- fresh\n</runtime_state>",
          metadata: {
            runtimeContextKind: "initial",
            runtimeContextMode: "compact",
            runtimeStateBody: "<runtime_state>\n## Active workers\n- fresh\n</runtime_state>",
            runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- fresh" }]
          }
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Post-compaction turn 1" }
      });
      await h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "w_clean_1",
        target: h.target,
        signal: new AbortController().signal
      });
      const storedAfterTurn1 = new AcpSessionStore(h.env.store.db).get(h.thread.id);
      expect(storedAfterTurn1?.syncedDigest?.includes(":lossy")).toBe(false);

      // Next compaction must reuse the warm session in-place instead of rebuilding cold.
      await h.runner.compactSession({
        threadId: h.thread.id,
        target: h.target,
        compactPrompt: "Summarize in place."
      });
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]!.sessionId).toBe(h.prompts[0]!.sessionId);
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("WakeScheduler falls back to a configured text-only ACP candidate on a text follow-up after compaction with retained historical images", async () => {
    const h = makeRunnerHarness({ preset: "droid", supportsImage: false });
    try {
      const oldImageMsg = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Historical screenshot",
          attachments: [makeImageAttachment("img_sched_hist", "sched-hist.png")]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Noted." }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "Prior turn summarized.",
          replacedRange: [1, 2],
          replacedCount: 1,
          compactedCount: 1,
          retained: [{ id: oldImageMsg.id }]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Text-only follow-up" }
      });

      const visionPrimary: ResolvedProviderConfig = {
        ...h.target,
        model: "vision-primary",
        modelRef: "prv_acp/vision-primary"
      };
      const textFallback: ResolvedProviderConfig = {
        ...h.target,
        model: "text-fallback",
        modelRef: "prv_acp/text-fallback"
      };

      const active = h.env.agentStore.getActiveMessages(h.thread.id);
      const filtered = filterEligibleTurnCandidates(
        [
          { candidate: { kind: "acp", target: visionPrimary, supportsImageInput: true }, originalIndex: 0 },
          { candidate: { kind: "acp", target: textFallback, supportsImageInput: false }, originalIndex: 1 }
        ],
        active,
        { includeImages: true, includeToolResultImages: true }
      );
      expect(filtered.acpPromptHasImages).toBe(false);
      expect(filtered.eligible.map((entry) => entry.originalIndex)).toEqual([0, 1]);

      const triedRefs: string[] = [];
      const schedulerAcpRunner = Object.create(h.runner) as AcpTurnRunner;
      schedulerAcpRunner.runTurn = async (input) => {
        triedRefs.push(input.target.modelRef);
        if (input.target.modelRef === visionPrimary.modelRef) {
          throw new Error("vision primary unavailable");
        }
        return h.runner.runTurn(input);
      };

      const scheduler = new WakeScheduler({
        agentStore: h.env.agentStore,
        lock: new WakeLock(),
        buildSystemPrompt: () => "System prompt",
        toolDispatcherForThread: () => stub<ToolDispatcher>({ dispatch: async () => ({ ok: true, result: null }) }),
        llmModel: {} as never,
        supportsInputForThread: () => true,
        supportsToolResultImagesForThread: () => true,
        turnCandidatesForThread: () => [
          { kind: "acp", target: visionPrimary, supportsImageInput: true },
          { kind: "acp", target: textFallback, supportsImageInput: false }
        ],
        acpRunner: schedulerAcpRunner,
        sse: stub<AgentSseEmitter>({ emit: () => {} }),
        buildToolScope: () => ({ kind: "manager", managerDir: process.cwd(), projectWorkingDirs: [] })
      });

      const wakeId = scheduler.wake(h.thread.id, "user", null);
      const deadline = Date.now() + 5_000;
      while (scheduler.isThreadBusy(h.thread.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(triedRefs).toEqual([visionPrimary.modelRef, textFallback.modelRef]);
      expect(h.env.agentStore.getWakeById(wakeId!)?.status).toBe("finished");
      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]!.imageCount).toBe(0);
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("queued screenshot after sticky text-only ACP fallback still routes to vision candidate when supportsInputForThread returns false", async () => {
    const h = makeRunnerHarness({ preset: "droid", supportsImage: true });
    try {
      const oldImageMsg = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Historical screenshot",
          attachments: [makeImageAttachment("img_sticky_hist", "sticky-hist.png")]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "assistant",
        source: "self",
        content: { type: "assistant", text: "Done." }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "Prior turn summarized.",
          replacedRange: [1, 2],
          replacedCount: 1,
          compactedCount: 1,
          retained: [{ id: oldImageMsg.id }]
        }
      });
      h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Wake 1 text-only follow-up" }
      });

      const visionPrimary: ResolvedProviderConfig = {
        ...h.target,
        model: "vision-primary",
        modelRef: "prv_acp/vision-primary"
      };
      const textFallback: ResolvedProviderConfig = {
        ...h.target,
        model: "text-fallback",
        modelRef: "prv_acp/text-fallback"
      };

      let stickyModelRef: string | null = null;
      let failVisionOnce = true;
      const triedRefs: string[] = [];
      const schedulerAcpRunner = Object.create(h.runner) as AcpTurnRunner;
      schedulerAcpRunner.runTurn = async (input) => {
        triedRefs.push(input.target.modelRef);
        if (input.target.modelRef === visionPrimary.modelRef && failVisionOnce) {
          failVisionOnce = false;
          throw new Error("vision primary transiently unavailable");
        }
        const res = await h.runner.runTurn(input);
        if (input.target.modelRef === textFallback.modelRef) {
          stickyModelRef = textFallback.modelRef;
        }
        return res;
      };

      const scheduler = new WakeScheduler({
        agentStore: h.env.agentStore,
        lock: new WakeLock(),
        buildSystemPrompt: () => "System prompt",
        toolDispatcherForThread: () => stub<ToolDispatcher>({ dispatch: async () => ({ ok: true, result: null }) }),
        llmModel: {} as never,
        // Mirrors AgentModelRouter: once textFallback becomes sticky, supportsInputForThread returns false.
        supportsInputForThread: () => stickyModelRef !== textFallback.modelRef,
        supportsToolResultImagesForThread: () => stickyModelRef !== textFallback.modelRef,
        turnCandidatesForThread: () =>
          stickyModelRef === textFallback.modelRef
            ? [
                { kind: "acp", target: textFallback, supportsImageInput: false },
                { kind: "acp", target: visionPrimary, supportsImageInput: true }
              ]
            : [
                { kind: "acp", target: visionPrimary, supportsImageInput: true },
                { kind: "acp", target: textFallback, supportsImageInput: false }
              ],
        acpRunner: schedulerAcpRunner,
        sse: stub<AgentSseEmitter>({ emit: () => {} }),
        buildToolScope: () => ({ kind: "manager", managerDir: process.cwd(), projectWorkingDirs: [] })
      });

      // Wake 1: visionPrimary fails, textFallback succeeds and becomes sticky.
      const wake1 = scheduler.wake(h.thread.id, "user", null);
      let deadline = Date.now() + 5_000;
      while (scheduler.isThreadBusy(h.thread.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(h.env.agentStore.getWakeById(wake1!)?.status).toBe("finished");
      expect(stickyModelRef as string | null).toBe(textFallback.modelRef);

      // Wake 2: queued screenshot arrives while textFallback is sticky (`supportsInputForThread === false`).
      // Scheduler must bypass sticky textFallback and deliver the screenshot to visionPrimary.
      const queuedShot = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Inspect this queued screenshot",
          attachments: [makeImageAttachment("img_sticky_queued", "queued-shot.png")]
        }
      });
      const wake2 = scheduler.wake(h.thread.id, "user", queuedShot.id);
      deadline = Date.now() + 5_000;
      while (scheduler.isThreadBusy(h.thread.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(h.env.agentStore.getWakeById(wake2!)?.status).toBe("finished");
      expect(triedRefs).toEqual([visionPrimary.modelRef, textFallback.modelRef, visionPrimary.modelRef]);
      expect(h.prompts[1]!.imageCount).toBe(1);
    } finally {
      await h.runner.dispose();
      await h.mcpServer.dispose();
    }
  });

  test("compression planning respects acpTurnBoundary for recovered in-wake and interleaved images", () => {
    const visionTarget: ResolvedProviderConfig = {
      provider: "acp",
      providerType: "acp",
      providerName: "prv_acp",
      model: "vision-primary",
      modelRef: "prv_acp/vision-primary",
      baseURL: "",
      apiKey: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      supportsReasoning: true,
      serviceTier: "",
      acp: { preset: "droid", command: "droid", args: ["acp"] }
    };
    const textOnlyTarget: ResolvedProviderConfig = {
      ...visionTarget,
      model: "text-only-acp",
      modelRef: "prv_acp/text-only-acp"
    };
    const candidates = [
      { kind: "acp" as const, target: visionTarget, supportsImageInput: true },
      { kind: "acp" as const, target: textOnlyTarget, supportsImageInput: false }
    ];
    const isBlocked = (ref: string) => ref === visionTarget.modelRef;

    // Case A: recovered in-wake compaction with pre-summary screenshot keeps vision primary
    // (parity with WakeScheduler), while a closed summary allows unpaused text-only ACP.
    const recoveredMessages: AgentMessage[] = [
      makeMsg(1, { role: "assistant", source: "self", content: { type: "assistant", text: "Earlier." } }),
      makeMsg(2, {
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Recovered screenshot ask",
          attachments: [makeImageAttachment("img_plan_rec", "rec.png")]
        }
      }),
      makeMsg(3, {
        role: "user",
        source: "compression",
        content: {
          type: "summary",
          summary: "In-wake summary.",
          replacedRange: [1, 1],
          replacedCount: 1,
          compactedCount: 1,
          retained: [{ id: "msg_2" }],
          lastCompletedTurnSeq: 1,
          wakeId: "wake_orig"
        }
      })
    ];
    expect(
      resolveActiveAcpTarget({
        turnCandidates: candidates,
        activeMessages: recoveredMessages,
        includeImages: true,
        includeToolResultImages: true,
        acpTurnBoundary: { activeWakeIds: ["wake_recovered", "wake_orig"] },
        isBlocked
      })?.modelRef
    ).toBe(visionTarget.modelRef);
    expect(
      resolveActiveAcpTarget({
        turnCandidates: candidates,
        activeMessages: recoveredMessages,
        includeImages: true,
        includeToolResultImages: true,
        acpTurnBoundary: { activeWakeIds: ["wake_unrelated"] },
        isBlocked
      })?.modelRef
    ).toBe(textOnlyTarget.modelRef);

    // Case B: pending interleaved screenshot behind an earlier assistant reply keeps vision primary.
    const interleavedMessages: AgentMessage[] = [
      makeMsg(5, {
        role: "user",
        source: "user",
        content: {
          type: "text",
          text: "Interleaved screenshot",
          attachments: [makeImageAttachment("img_plan_int", "int.png")]
        }
      }),
      makeMsg(6, { role: "assistant", source: "self", content: { type: "assistant", text: "Reply to earlier turn." } })
    ];
    expect(
      resolveActiveAcpTarget({
        turnCandidates: candidates,
        activeMessages: interleavedMessages,
        includeImages: true,
        includeToolResultImages: true,
        acpTurnBoundary: { minPendingSeq: 5, minPendingSupersededAfterSeq: 6 },
        isBlocked
      })?.modelRef
    ).toBe(visionTarget.modelRef);
  });

  test("strips superseded initial runtime_state using runtimeSections without runtimeStateBody and preserves legacy fallback", async () => {
    const staleState = "<runtime_state>\n## Active workers\n- w1 working\n</runtime_state>";
    const freshState = "<runtime_state>\n## Active workers\n- w1 done\n</runtime_state>";

    // 1. New format (runtimeSections only, no runtimeStateBody) with static prefix:
    //    strips the superseded <runtime_state> tail and keeps the static prefix.
    const strippedWithPrefix = await packMessagesToContentBlocksWithMeta({
      messages: [
        makeMsg(1, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: `[initial_context]\n\n## Identity\n- Name: Nova\n\n${staleState}`,
            metadata: {
              runtimeContextKind: "initial",
              runtimeContextMode: "compact",
              runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 working" }]
            }
          }
        }),
        makeMsg(2, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: freshState,
            metadata: {
              runtimeContextKind: "update",
              runtimeContextMode: "compact",
              runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 done" }]
            }
          }
        }),
        makeMsg(3, { role: "user", source: "user", content: { type: "text", text: "Continue" } })
      ],
      freshSession: true,
      supportsImages: true,
      imageDataDir: null
    });
    const prefixText = textOf(strippedWithPrefix.blocks);
    expect(prefixText).toContain("## Identity\n- Name: Nova");
    expect(prefixText).toContain("- w1 done");
    expect(prefixText).not.toContain("- w1 working");

    // 2. New format without static prefix: drops the header-only [initial_context] completely.
    const strippedHeaderOnly = await packMessagesToContentBlocksWithMeta({
      messages: [
        makeMsg(1, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: `[initial_context]\n\n${staleState}`,
            metadata: {
              runtimeContextKind: "initial",
              runtimeContextMode: "compact",
              runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 working" }]
            }
          }
        }),
        makeMsg(2, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: freshState,
            metadata: {
              runtimeContextKind: "update",
              runtimeContextMode: "compact",
              runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 done" }]
            }
          }
        }),
        makeMsg(3, { role: "user", source: "user", content: { type: "text", text: "Continue" } })
      ],
      freshSession: true,
      supportsImages: true,
      imageDataDir: null
    });
    const headerOnlyText = textOf(strippedHeaderOnly.blocks);
    expect(headerOnlyText).not.toContain("[initial_context]");
    expect(headerOnlyText).not.toContain("- w1 working");
    expect(headerOnlyText).toContain("- w1 done");

    // 3. Legacy format (runtimeStateBody only, no runtimeSections) still strips cleanly.
    const legacyStripped = await packMessagesToContentBlocksWithMeta({
      messages: [
        makeMsg(1, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: "[initial_context]\n\n## Identity\n- Name: Nova\n\nLegacy state v1",
            metadata: {
              runtimeContextKind: "initial",
              runtimeContextMode: "compact",
              runtimeStateBody: "Legacy state v1"
            }
          }
        }),
        makeMsg(2, {
          role: "user",
          source: "runtime-context",
          content: {
            type: "text",
            text: freshState,
            metadata: {
              runtimeContextKind: "update",
              runtimeContextMode: "compact",
              runtimeSections: [{ key: "workers", heading: "## Active workers", body: "- w1 done" }]
            }
          }
        }),
        makeMsg(3, { role: "user", source: "user", content: { type: "text", text: "Continue" } })
      ],
      freshSession: true,
      supportsImages: true,
      imageDataDir: null
    });
    const legacyText = textOf(legacyStripped.blocks);
    expect(legacyText).toContain("## Identity\n- Name: Nova");
    expect(legacyText).not.toContain("Legacy state v1");
    expect(legacyText).toContain("- w1 done");
  });
});
