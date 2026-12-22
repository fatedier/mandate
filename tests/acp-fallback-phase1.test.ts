import { afterEach, describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import {
  FLAP_WINDOW_MS, ModelPauses
} from "../src/server/modules/llm/model-pauses.js";
import {
  MID_TURN_CONTINUATION_NOTE, packMessagesToContentBlocksWithMeta
} from "../src/server/modules/acp/acp-turn-helpers.js";
import type { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import type { WakeTurnCandidate } from "../src/server/modules/agent/wake-loop.js";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import { createThreadModels } from "../src/server/runtime/thread-models.js";
import { createAgentModelRouter, threadRouteSources } from "../src/server/runtime/agent-model-router.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { resolveModelSelection } from "../src/server/config/model-resolution.js";
import { modelSwitchOf } from "../src/shared/model-switch.js";
import { loadConfig } from "../src/server/config.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import { stub } from "./helpers/typed.js";

function makeAcpTarget(
  providerName: string,
  model: string,
  preset: "droid" | "agy" | "codex" | "grok" = "droid"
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

function makeMsg(
  seq: number,
  overrides: Partial<AgentMessage> & Pick<AgentMessage, "role" | "source" | "content">
): AgentMessage {
  return {
    id: overrides.id ?? `msg_${seq}`,
    threadId: overrides.threadId ?? "thr_test",
    seq,
    role: overrides.role,
    source: overrides.source,
    sourceThreadId: overrides.sourceThreadId ?? null,
    wakeId: overrides.wakeId ?? null,
    content: overrides.content,
    createdAt: overrides.createdAt ?? new Date(Date.UTC(2026, 11, 10, 12, 0, seq)).toISOString()
  };
}

describe("ModelPauses explicit cooldown, 60m cap, anti-flap, and single-model unlock", () => {
  test("escalates explicit pause when a model fails again within the 15m anti-flap window", () => {
    let t = 5_000_000;
    const pauses = new ModelPauses({ now: () => t, log: () => {} });

    const firstUntil = pauses.pause("droid/opus", { durationMs: 5 * 60_000, reason: "transient" });
    expect(firstUntil - t).toBe(5 * 60_000);

    t = firstUntil + 60_000;
    const ticket = pauses.begin("droid/opus");
    expect(ticket).not.toBeNull();
    pauses.end("droid/opus", ticket, "succeeded");

    t += FLAP_WINDOW_MS - 60_000;
    const secondUntil = pauses.pause("droid/opus", { durationMs: 5 * 60_000, reason: "flapped" });
    expect(secondUntil - t).toBe(15 * 60_000);

    t = secondUntil + 60_000;
    const secondTicket = pauses.begin("droid/opus");
    pauses.end("droid/opus", secondTicket, "succeeded");
    t += 60_000;
    const thirdUntil = pauses.pause("droid/opus", { durationMs: 5 * 60_000, reason: "flapped again" });
    expect(thirdUntil - t).toBe(30 * 60_000);
  });
});

describe("ACP mid-turn continuation helpers", () => {
  test("appends MID_TURN_CONTINUATION_NOTE when packing a mid-turn handoff", async () => {
    const msgs: AgentMessage[] = [
      makeMsg(1, { role: "user", source: "user", content: { type: "text", text: "Continue task" } })
    ];
    const packed = await packMessagesToContentBlocksWithMeta({
      messages: msgs,
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      continuationNote: MID_TURN_CONTINUATION_NOTE
    });
    const text = packed.blocks
      .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
    expect(text).toEndWith(MID_TURN_CONTINUATION_NOTE);
  });

  test("appends inputNote only on non-empty turns and omits chat_history hint when hasChatHistory is false", async () => {
    const msgs: AgentMessage[] = [
      makeMsg(1, { role: "user", source: "user", content: { type: "text", text: "Check alert" } })
    ];
    const withNote = await packMessagesToContentBlocksWithMeta({
      messages: msgs,
      freshSession: false,
      supportsImages: false,
      imageDataDir: null,
      inputNote: "Reply NO_REPORT if nothing needs reporting."
    });
    const textWithNote = withNote.blocks
      .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
    expect(textWithNote).toContain("Reply NO_REPORT if nothing needs reporting.");

    const emptyTurn = await packMessagesToContentBlocksWithMeta({
      messages: [],
      freshSession: false,
      supportsImages: false,
      imageDataDir: null,
      inputNote: "Reply NO_REPORT if nothing needs reporting."
    });
    expect(emptyTurn.blocks).toEqual([]);

    const longMsgs: AgentMessage[] = [
      ...Array.from({ length: 10 }, (_, idx) =>
        idx % 2 === 0
          ? makeMsg(idx + 1, {
              role: "user",
              source: "user",
              content: { type: "text", text: `Historical user ${idx + 1}: ${"x".repeat(400)}` }
            })
          : makeMsg(idx + 1, {
              role: "assistant",
              source: "self",
              content: { type: "assistant", text: `Historical reply ${idx + 1}: ${"y".repeat(400)}` }
            })
      ),
      makeMsg(11, {
        role: "user",
        source: "user",
        content: { type: "text", text: "Current question" }
      })
    ];
    const trimmedNoHistory = await packMessagesToContentBlocksWithMeta({
      messages: longMsgs,
      freshSession: true,
      supportsImages: false,
      imageDataDir: null,
      maxPromptBytes: 1800,
      hasChatHistory: false
    });
    const trimmedText = trimmedNoHistory.blocks
      .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
    expect(trimmedText).toContain("Earlier conversation history omitted");
    expect(trimmedText).not.toContain("chat_history");
  });
});

describe("Manual override isolation, sticky Default routing, and cleanup", () => {
  let env: StoresEnv | null = null;
  afterEach(() => {
    env?.cleanup();
    env = null;
  });

  test("switching a parent thread model clears sticky fallback on inheriting subagents while keeping independent subagents", () => {
    env = freshStoresEnv();
    const cfg = loadConfig(env.dir);
    cfg.models.providers = {
      cli: {
        type: "acp",
        baseURL: "",
        apiKey: "",
        acp: { preset: "droid", command: "not-run", args: [] },
        models: ["primary", "backup", "chosen"].map((id) => ({ id, input: ["text"] }))
      }
    };
    cfg.agent.manager = resolveModelSelection(cfg, { model: "cli/primary", reasoningEffort: "provider-default" });
    cfg.agent.managerFallbacks = [resolveModelSelection(cfg, { model: "cli/backup", reasoningEffort: "provider-default" })];

    const parent = env.agentStore.createManagerThread("Release");
    const child = env.agentStore.createSubagentThread("task_sub_inherit");
    const backgroundTasks = new BackgroundTaskStore(env.store.db);
    backgroundTasks.create({
      id: "task_sub_inherit",
      parentThreadId: parent.id,
      childThreadId: child.id,
      type: "general",
      title: "Subagent",
      task: "Run check"
    });
    const providers = createAgentRuntimeProviders(cfg);
    const recorders = createAgentRuntimeLlmRecorders({ config: cfg, store: env.store });
    const router = createAgentModelRouter({
      config: () => cfg,
      providers: () => providers,
      recorders: () => recorders,
      store: env.store,
      ...threadRouteSources({ agentStore: env.agentStore, backgroundTasks }),
      stickyFallbackOf: (id) => env!.agentStore.getThreadFallbackState(id)?.stickyModelRef ?? null
    });
    const models = createThreadModels({ config: () => cfg, agentStore: env.agentStore, router });

    env.agentStore.setThreadFallbackState(child.id, {
      stickyModelRef: "cli/backup",
      stickyFromRef: "cli/primary",
      activeFallbackRef: "cli/backup"
    });
    expect(router.firstModelFor(child.id).ref).toBe("cli/backup");
    const versionBefore = env.agentStore.threadModelSelectionVersion(child.id);

    const changed = models.set(parent.id, "cli/chosen");
    expect(changed.ok).toBe(true);
    expect(env.agentStore.getThreadFallbackState(child.id)).toBeNull();
    expect(env.agentStore.threadModelSelectionVersion(child.id)).toBe(versionBefore + 1);
    expect(router.firstModelFor(child.id).ref).toBe("cli/chosen");
    expect(router.turnCandidatesFor(child.id).map((c) => (c.kind === "acp" ? c.target.modelRef : ""))).toEqual([
      "cli/chosen"
    ]);

    // Independent page subagent on its own route keeps its sticky state when parent changes.
    const pageChild = env.agentStore.createSubagentThread("task_sub_page");
    backgroundTasks.create({
      id: "task_sub_page",
      parentThreadId: parent.id,
      childThreadId: pageChild.id,
      type: "page",
      title: "Page update",
      task: "Refresh page"
    });
    cfg.agent.fastRouteSet = true;
    cfg.agent.fast = resolveModelSelection(cfg, { model: "cli/primary", reasoningEffort: "provider-default" });
    cfg.agent.fastFallbacks = [resolveModelSelection(cfg, { model: "cli/backup", reasoningEffort: "provider-default" })];
    env.agentStore.setThreadFallbackState(pageChild.id, {
      stickyModelRef: "cli/backup",
      stickyFromRef: "cli/primary",
      activeFallbackRef: "cli/backup"
    });
    expect(models.set(parent.id, null).ok).toBe(true);
    expect(env.agentStore.getThreadFallbackState(pageChild.id)?.stickyModelRef).toBe("cli/backup");
  });

});

describe("WakeScheduler L1 fallback transitions, sticky ACP locking, and mid-turn continuation", () => {
  let env: StoresEnv | null = null;
  afterEach(() => {
    env?.cleanup();
    env = null;
  });

  function makeSchedulerHarness(opts: {
    baseCandidates: (nativeModel: ReturnType<typeof createMockLLM>) => WakeTurnCandidate[];
    onAcpTurn: (input: {
      threadId: string;
      wakeId: string;
      target: ResolvedProviderConfig;
      continuationNote?: string;
      onBeforeFirstPersist?: () => void;
    }) => Promise<{ stepCount: number }>;
    nativeResponses?: Array<{ text: string }>;
    pauses?: ModelPauses;
  }) {
    env = freshStoresEnv();
    const mcpServer = new MandateMcpServer();
    const nativeModel = createMockLLM(
      opts.nativeResponses ?? [{ text: "native reply" }],
      { mode: "stream", modelId: "claude-sonnet" }
    );
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async (input) =>
        opts.onAcpTurn({
          threadId: input.threadId,
          wakeId: input.wakeId,
          target: input.target,
          continuationNote: input.continuationNote,
          onBeforeFirstPersist: input.onBeforeFirstPersist
        }),
      dispose: async () => {}
    });

    const sseEvents: Array<{ event: string; data: unknown }> = [];
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: nativeModel,
      acpRunner,
      modelPauses: opts.pauses,
      sse: {
        emit: (event, data) => {
          sseEvents.push({ event, data });
        }
      },
      turnCandidatesForThread: (tid) => {
        const list = opts.baseCandidates(nativeModel);
        const override = env!.agentStore.threadModelOverride(tid);
        if (override) {
          const picked = list.find((c) => (c.kind === "acp" ? c.target.modelRef : `${c.candidate.meta?.providerName}/${c.candidate.meta?.model}`) === override);
          return picked ? [picked] : list.slice(0, 1);
        }
        const sticky = env!.agentStore.getThreadFallbackState(tid)?.stickyModelRef ?? null;
        if (!sticky) return list;
        const idx = list.findIndex((c) => (c.kind === "acp" ? c.target.modelRef : `${c.candidate.meta?.providerName}/${c.candidate.meta?.model}`) === sticky);
        if (idx <= 0) return list;
        return [list[idx]!, ...list.slice(0, idx), ...list.slice(idx + 1)];
      },
      routePrimaryRefForThread: () => {
        const first = opts.baseCandidates(nativeModel)[0];
        if (!first) return null;
        return first.kind === "acp"
          ? first.target.modelRef
          : `${first.candidate.meta?.providerName}/${first.candidate.meta?.model}`;
      },
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);
    return { env, thread, mcpServer, wakeAndWait, sseEvents, nativeModel };
  }

  test("ACP -> API bridge does not spam notices while paused, emits return notice, and clears state on recovery", async () => {
    const targetA = makeAcpTarget("droid", "opus", "droid");
    const pauses = new ModelPauses({ log: () => {} });
    let failA = true;
    const acpCalls: string[] = [];

    const h = makeSchedulerHarness({
      pauses,
      nativeResponses: [{ text: "api 1" }, { text: "api 2" }],
      baseCandidates: (nativeModel) => [
        { kind: "acp", target: targetA },
        {
          kind: "native",
          candidate: {
            model: nativeModel,
            meta: { provider: "anthropic", providerName: "api", model: "claude-sonnet" }
          }
        }
      ],
      onAcpTurn: async ({ threadId, wakeId, target, onBeforeFirstPersist }) => {
        acpCalls.push(target.modelRef);
        if (failA) {
          pauses.pause(target.modelRef, { durationMs: 10 * 60_000, reason: "503" });
          throw new Error("503 Service Unavailable");
        }
        onBeforeFirstPersist?.();
        h.env.agentStore.appendMessage({
          threadId,
          role: "assistant",
          source: "self",
          wakeId,
          content: { type: "assistant", text: "back on ACP", endTurn: true }
        });
        return { stepCount: 1 };
      }
    });

    try {
      const send = async (text: string) => {
        const m = h.env.agentStore.appendMessage({
          threadId: h.thread.id,
          role: "user",
          source: "user",
          content: { type: "text", text }
        });
        await h.wakeAndWait(h.thread.id, "user", m.id);
      };

      // Turn 1: A fails and pauses -> API C answers as unlocked bridge.
      await send("turn 1");
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)).toEqual({
        stickyModelRef: null,
        stickyFromRef: "droid/opus",
        activeFallbackRef: "api/claude-sonnet"
      });
      expect(h.env.agentStore.getMessagesSince(h.thread.id, 0).filter((m) => m.source === "model-switch")).toHaveLength(1);

      // Turn 2: A still paused -> API C answers with NO duplicate notice.
      await send("turn 2");
      expect(acpCalls).toEqual(["droid/opus"]);
      expect(h.env.agentStore.getMessagesSince(h.thread.id, 0).filter((m) => m.source === "model-switch")).toHaveLength(1);

      // Turn 3: A unpauses and recovers -> returns to A, clears fallback state, emits return notice.
      failA = false;
      pauses.clearModel("droid/opus");
      await send("turn 3");
      expect(acpCalls).toEqual(["droid/opus", "droid/opus"]);
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)).toBeNull();
      const notices = h.env.agentStore
        .getMessagesSince(h.thread.id, 0)
        .filter((m) => m.source === "model-switch")
        .map((m) => modelSwitchOf(m.content));
      expect(notices).toHaveLength(2);
      expect(notices[1]).toMatchObject({
        fromRef: "api/claude-sonnet",
        toRef: "droid/opus",
        returned: true,
        sticky: false
      });
    } finally {
      await h.mcpServer.dispose();
    }
  });

  test("injects MID_TURN_CONTINUATION_NOTE when handing off mid-turn after completed tool calls", async () => {
    const targetA = makeAcpTarget("droid", "opus", "droid");
    const targetB = makeAcpTarget("agy", "gemini", "agy");
    let receivedNote: string | undefined;

    const h = makeSchedulerHarness({
      baseCandidates: () => [
        { kind: "acp", target: targetA },
        { kind: "acp", target: targetB }
      ],
      onAcpTurn: async ({ threadId, wakeId, target, continuationNote, onBeforeFirstPersist }) => {
        if (target.modelRef === "droid/opus") {
          h.env.agentStore.appendMessage({
            threadId,
            role: "assistant",
            source: "self",
            wakeId,
            content: {
              type: "assistant",
              toolCalls: [{ toolCallId: "tc_edit_1", toolName: "edit", args: { path: "a.ts" } }],
              endTurn: false
            }
          });
          h.env.agentStore.appendMessage({
            threadId,
            role: "user",
            source: "self",
            wakeId,
            content: { type: "tool_result", toolCallId: "tc_edit_1", toolName: "edit", result: "file updated" }
          });
          throw new Error("503 Service Unavailable");
        }
        receivedNote = continuationNote;
        onBeforeFirstPersist?.();
        h.env.agentStore.appendMessage({
          threadId,
          role: "assistant",
          source: "self",
          wakeId,
          content: { type: "assistant", text: "finished after handoff", endTurn: true }
        });
        return { stepCount: 1 };
      }
    });

    try {
      const m = h.env.agentStore.appendMessage({
        threadId: h.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Edit a.ts and verify" }
      });
      await h.wakeAndWait(h.thread.id, "user", m.id);
      expect(receivedNote).toBe(MID_TURN_CONTINUATION_NOTE);
    } finally {
      await h.mcpServer.dispose();
    }
  });

  test("records intermediate ACP B -> native C transition when native A fails into ACP B and B fails after persisting partial progress", async () => {
    const targetB = makeAcpTarget("agy", "gemini", "agy");
    const failingA = createMockLLM(
      [{ error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) }],
      { mode: "stream", modelId: "m1" }
    );
    const nativeC = createMockLLM([{ text: "final answer from C" }], { mode: "stream", modelId: "m3" });

    env = freshStoresEnv();
    const mcpServer = new MandateMcpServer();
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async (input) => {
        input.onBeforeFirstPersist?.();
        env!.agentStore.appendMessage({
          threadId: input.threadId,
          role: "assistant",
          source: "self",
          wakeId: input.wakeId,
          content: { type: "assistant", text: "partial progress", endTurn: false }
        });
        throw new Error("503 Service Unavailable");
      },
      dispose: async () => {}
    });

    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: nativeC,
      acpRunner,
      turnCandidatesForThread: () => [
        {
          kind: "native",
          candidate: { model: failingA, meta: { provider: "openai", providerName: "api1", model: "m1" } }
        },
        { kind: "acp", target: targetB },
        {
          kind: "native",
          candidate: { model: nativeC, meta: { provider: "anthropic", providerName: "api3", model: "m3" } }
        }
      ],
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);
    try {
      const m = env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Run chain" }
      });
      await wakeAndWait(thread.id, "user", m.id);

      const notices = env.agentStore
        .getMessagesSince(thread.id, 0)
        .filter((msg) => msg.source === "model-switch")
        .map((msg) => modelSwitchOf(msg.content));
      expect(notices).toHaveLength(2);
      expect(notices[0]).toMatchObject({ fromRef: "api1/m1", toRef: "agy/gemini" });
      expect(notices[1]).toMatchObject({ fromRef: "agy/gemini", toRef: "api3/m3" });
      expect(env.agentStore.getThreadFallbackState(thread.id)).toEqual({
        stickyModelRef: null,
        stickyFromRef: "agy/gemini",
        activeFallbackRef: "api3/m3"
      });
    } finally {
      await mcpServer.dispose();
    }
  });

  test("same-wake follow-up step on active native bridge does not emit a duplicate notice from a paused intermediate ACP or overwrite stickyFromRef", async () => {
    const targetA = makeAcpTarget("droid", "opus", "droid");
    const targetB = makeAcpTarget("agy", "gemini", "agy");
    const pauses = new ModelPauses({ log: () => {} });
    // Intermediate ACP B is already paused (e.g. quota cooldown).
    pauses.pause(targetB.modelRef, { durationMs: 10 * 60_000, reason: "quota" });

    let failA = true;
    const fullReplayCalls: string[] = [];
    const nativeC = createMockLLM(
      [
        {
          toolCalls: [{ toolCallId: "tc_note_1", toolName: "record_note", args: {} }],
          finishReason: "tool-calls"
        },
        { text: "final summary from C" }
      ],
      { mode: "stream", modelId: "gemini-4-neon" }
    );

    env = freshStoresEnv();
    const mcpServer = new MandateMcpServer();
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async ({ threadId, wakeId, target, onBeforeFirstPersist }) => {
        if (target.modelRef === targetA.modelRef && failA) {
          throw new Error("request timed out");
        }
        onBeforeFirstPersist?.();
        env!.agentStore.appendMessage({
          threadId,
          role: "assistant",
          source: "self",
          wakeId,
          content: { type: "assistant", text: "back on primary ACP A", endTurn: true }
        });
        return { stepCount: 1 };
      },
      dispose: async () => {}
    });

    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: nativeC,
      acpRunner,
      modelPauses: pauses,
      onBeforeFullReplay: async (_tid, _wid, opts) => {
        fullReplayCalls.push(`${opts?.targetKind ?? ""}:${opts?.targetModelRef ?? ""}`);
        return false;
      },
      turnCandidatesForThread: () => [
        { kind: "acp", target: targetA },
        { kind: "acp", target: targetB },
        {
          kind: "native",
          candidate: { model: nativeC, meta: { provider: "openai", providerName: "cindy", model: "gemini-4-neon" } }
        }
      ],
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);
    try {
      const m1 = env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Apply routes and summarize" }
      });
      await wakeAndWait(thread.id, "user", m1.id);

      // Step 1 fell back droid/opus -> cindy/gemini (timed out); Step 2 continued
      // on cindy/gemini after droid/opus was filtered by failedRefs and paused
      // agy/gemini became candidates[0]. Only ONE switch notice must exist, and
      // stickyFromRef must remain droid/opus.
      const noticesAfterWake1 = env.agentStore
        .getMessagesSince(thread.id, 0)
        .filter((msg) => msg.source === "model-switch")
        .map((msg) => modelSwitchOf(msg.content));
      expect(noticesAfterWake1).toHaveLength(1);
      expect(noticesAfterWake1[0]).toMatchObject({
        fromRef: "droid/opus",
        toRef: "cindy/gemini-4-neon",
        reason: "timed out",
        sticky: false
      });
      expect(env.agentStore.getThreadFallbackState(thread.id)).toEqual({
        stickyModelRef: null,
        stickyFromRef: "droid/opus",
        activeFallbackRef: "cindy/gemini-4-neon"
      });
      // Context-budget compaction check still runs on continuation steps for C's
      // window, while the mid-turn handoff note is NOT re-injected when C simply
      // continues its own turn with no intervening ACP work.
      expect(fullReplayCalls).toEqual(["native:cindy/gemini-4-neon", "native:cindy/gemini-4-neon"]);
      expect(nativeC.calls).toHaveLength(2);
      expect(JSON.stringify(nativeC.calls[1]!.options.prompt)).not.toContain(MID_TURN_CONTINUATION_NOTE);

      // Next wake: once droid/opus recovers, stickyFromRef matches and cleanly
      // emits the primary-recovered return notice and clears fallback state.
      failA = false;
      const m2 = env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Follow-up after recovery" }
      });
      await wakeAndWait(thread.id, "user", m2.id);

      expect(env.agentStore.getThreadFallbackState(thread.id)).toBeNull();
      const noticesAfterWake2 = env.agentStore
        .getMessagesSince(thread.id, 0)
        .filter((msg) => msg.source === "model-switch")
        .map((msg) => modelSwitchOf(msg.content));
      expect(noticesAfterWake2).toHaveLength(2);
      expect(noticesAfterWake2[1]).toMatchObject({
        fromRef: "cindy/gemini-4-neon",
        toRef: "droid/opus",
        reason: "primary recovered",
        returned: true,
        sticky: false
      });
    } finally {
      await mcpServer.dispose();
    }
  });

  test("preserves outgoing handoff notice and mid-turn continuation note when an intervening ACP persists progress before failing back to the previous native bridge", async () => {
    const targetA = makeAcpTarget("droid", "opus", "droid");
    const targetB = makeAcpTarget("agy", "gemini", "agy");
    const pauses = new ModelPauses({ log: () => {} });
    // Initially B is paused; after Step 1 on C finishes, B unpauses and runs in Step 2.
    pauses.pause(targetB.modelRef, { durationMs: 10 * 60_000, reason: "quota" });

    let bCalls = 0;
    const nativeC = createMockLLM(
      [
        {
          toolCalls: [{ toolCallId: "tc_step1", toolName: "record_note", args: {} }],
          finishReason: "tool-calls"
        },
        { text: "finished after B handoff" }
      ],
      { mode: "stream", modelId: "gemini-4-neon" }
    );

    env = freshStoresEnv();
    const mcpServer = new MandateMcpServer();
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async ({ threadId, wakeId, target, onBeforeFirstPersist }) => {
        if (target.modelRef === targetA.modelRef) {
          throw new Error("request timed out");
        }
        bCalls += 1;
        onBeforeFirstPersist?.();
        env!.agentStore.appendMessage({
          threadId,
          role: "assistant",
          source: "self",
          wakeId,
          content: {
            type: "assistant",
            toolCalls: [{ toolCallId: "tc_b_work", toolName: "edit", args: { path: "b.ts" } }],
            endTurn: false
          }
        });
        env!.agentStore.appendMessage({
          threadId,
          role: "user",
          source: "self",
          wakeId,
          content: { type: "tool_result", toolCallId: "tc_b_work", toolName: "edit", result: "done" }
        });
        throw new Error("request timed out");
      },
      dispose: async () => {}
    });

    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      toolDispatcherForThread: () => ({
        registry: { tools: {} },
        dispatch: async () => {
          // Simulate B's pause expiring between Step 1 and Step 2.
          pauses.clearModel(targetB.modelRef);
          return { result: "ok" };
        }
      }),
      llmModel: nativeC,
      acpRunner,
      modelPauses: pauses,
      turnCandidatesForThread: () => [
        { kind: "acp", target: targetA },
        { kind: "acp", target: targetB },
        {
          kind: "native",
          candidate: { model: nativeC, meta: { provider: "openai", providerName: "cindy", model: "gemini-4-neon" } }
        }
      ],
      providerDisplayName: (id) => id
    });

    const thread = env.agentStore.getOrCreateThread("personal", null);
    try {
      const m = env.agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Run multi-step turn" }
      });
      await wakeAndWait(thread.id, "user", m.id);

      expect(bCalls).toBe(1);
      expect(nativeC.calls).toHaveLength(2);
      // Because B persisted tool work before failing back to C, C must receive
      // the mid-turn continuation note and record the B -> C handoff.
      expect(JSON.stringify(nativeC.calls[1]!.options.prompt)).toContain(MID_TURN_CONTINUATION_NOTE);
      const notices = env.agentStore
        .getMessagesSince(thread.id, 0)
        .filter((msg) => msg.source === "model-switch")
        .map((msg) => modelSwitchOf(msg.content));
      expect(notices.at(-1)).toMatchObject({
        fromRef: "agy/gemini",
        toRef: "cindy/gemini-4-neon",
        reason: "timed out",
        sticky: false
      });
      expect(env.agentStore.getThreadFallbackState(thread.id)).toEqual({
        stickyModelRef: null,
        stickyFromRef: "agy/gemini",
        activeFallbackRef: "cindy/gemini-4-neon"
      });
    } finally {
      await mcpServer.dispose();
    }
  });

  test("preserves ACP persistence across retry_once and still sends mid-turn continuation note to a secondary native fallback D when primary native C fails", async () => {
    const targetA = makeAcpTarget("droid", "opus", "droid");
    const targetB = makeAcpTarget("agy", "gemini", "agy");
    const pauses = new ModelPauses({ log: () => {} });
    pauses.pause(targetB.modelRef, { durationMs: 10 * 60_000, reason: "quota" });

    // Scenario 1: B unpauses on Step 2, persists tool work on attempt 1, gets
    // retry_once, then fails before persisting on attempt 2 -> must still
    // record B -> C handoff and pass MID_TURN_CONTINUATION_NOTE to C.
    let bCalls = 0;
    const nativeC1 = createMockLLM(
      [
        {
          toolCalls: [{ toolCallId: "tc_step1", toolName: "record_note", args: {} }],
          finishReason: "tool-calls"
        },
        { text: "finished after B retry failure" }
      ],
      { mode: "stream", modelId: "gemini-4-neon" }
    );

    env = freshStoresEnv();
    let mcpServer = new MandateMcpServer();
    const acpRunner1 = stub<AcpTurnRunner>({
      runTurn: async ({ threadId, wakeId, target, onBeforeFirstPersist }) => {
        if (target.modelRef === targetA.modelRef) throw new Error("request timed out");
        bCalls += 1;
        if (bCalls === 1) {
          onBeforeFirstPersist?.();
          env!.agentStore.appendMessage({
            threadId,
            role: "assistant",
            source: "self",
            wakeId,
            content: {
              type: "assistant",
              toolCalls: [{ toolCallId: "tc_b_retry", toolName: "edit", args: { path: "b.ts" } }],
              endTurn: false
            }
          });
          env!.agentStore.appendMessage({
            threadId,
            role: "user",
            source: "self",
            wakeId,
            content: { type: "tool_result", toolCallId: "tc_b_retry", toolName: "edit", result: "done" }
          });
        }
        throw new Error("503 Service Unavailable");
      },
      dispose: async () => {}
    });

    const s1 = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      toolDispatcherForThread: () => ({
        registry: { tools: {} },
        dispatch: async () => {
          pauses.clearModel(targetB.modelRef);
          return { result: "ok" };
        }
      }),
      llmModel: nativeC1,
      acpRunner: acpRunner1,
      modelPauses: pauses,
      acpRetryBackoffMs: 1,
      judgeAcpFallback: async ({ alreadyRetried }) => ({
        action: alreadyRetried ? "fallback" : "retry_once",
        category: "transient",
        shortReason: "transient error",
        resetAfterSeconds: null,
        pauseMinutes: null
      }),
      turnCandidatesForThread: () => [
        { kind: "acp", target: targetA },
        { kind: "acp", target: targetB },
        {
          kind: "native",
          candidate: { model: nativeC1, meta: { provider: "openai", providerName: "cindy", model: "gemini-4-neon" } }
        }
      ],
      providerDisplayName: (id) => id
    });

    const thread1 = env.agentStore.getOrCreateThread("personal", null);
    try {
      const m = env.agentStore.appendMessage({
        threadId: thread1.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Retry B then fall back to C" }
      });
      await s1.wakeAndWait(thread1.id, "user", m.id);
      expect(bCalls).toBe(2);
      expect(env.agentStore.getThreadFallbackState(thread1.id)).toEqual({
        stickyModelRef: null,
        stickyFromRef: "agy/gemini",
        activeFallbackRef: "cindy/gemini-4-neon"
      });
      expect(JSON.stringify(nativeC1.calls[1]!.options.prompt)).toContain(MID_TURN_CONTINUATION_NOTE);
    } finally {
      await mcpServer.dispose();
    }

    // Scenario 2: Native C completes Step 1 tools, then fails on Step 2 ->
    // secondary native candidate D in the same segment must still receive
    // MID_TURN_CONTINUATION_NOTE even though C had it suppressed.
    const pauses2 = new ModelPauses({ log: () => {} });
    pauses2.pause(targetB.modelRef, { durationMs: 10 * 60_000, reason: "quota" });
    const nativeC2 = createMockLLM(
      [
        {
          toolCalls: [{ toolCallId: "tc_c_work", toolName: "record_note", args: {} }],
          finishReason: "tool-calls"
        },
        { error: Object.assign(new Error("400 bad request"), { statusCode: 400 }) }
      ],
      { mode: "stream", modelId: "gemini-4-neon" }
    );
    const nativeD = createMockLLM([{ text: "finished by D" }], { mode: "stream", modelId: "backup-model" });
    mcpServer = new MandateMcpServer();
    const acpRunner2 = stub<AcpTurnRunner>({
      runTurn: async () => { throw new Error("request timed out"); },
      dispose: async () => {}
    });
    const s2 = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: nativeC2,
      acpRunner: acpRunner2,
      modelPauses: pauses2,
      turnCandidatesForThread: () => [
        { kind: "acp", target: targetA },
        { kind: "acp", target: targetB },
        {
          kind: "native",
          candidate: { model: nativeC2, meta: { provider: "openai", providerName: "cindy", model: "gemini-4-neon" } }
        },
        {
          kind: "native",
          candidate: { model: nativeD, meta: { provider: "openai", providerName: "backup", model: "backup-model" } }
        }
      ],
      providerDisplayName: (id) => id
    });
    const thread2 = env.agentStore.getOrCreateThread("manager", "thr_d_handoff");
    try {
      const m = env.agentStore.appendMessage({
        threadId: thread2.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Fail C on step 2 into D" }
      });
      await s2.wakeAndWait(thread2.id, "user", m.id);
      expect(nativeC2.calls).toHaveLength(2);
      expect(JSON.stringify(nativeC2.calls[1]!.options.prompt)).not.toContain(MID_TURN_CONTINUATION_NOTE);
      expect(nativeD.calls).toHaveLength(1);
      expect(JSON.stringify(nativeD.calls[0]!.options.prompt)).toContain(MID_TURN_CONTINUATION_NOTE);
    } finally {
      await mcpServer.dispose();
    }
  });

  test("releases sticky lock when the sticky ACP fallback itself fails over to native or back to the original ACP primary", async () => {
    const primaryA = makeAcpTarget("agy", "gemini", "agy");
    const stickyB = makeAcpTarget("droid", "opus", "droid");
    const pauses = new ModelPauses({ log: () => {} });
    let failA = true;
    let failB = false;
    const acpCalls: string[] = [];

    const h = makeSchedulerHarness({
      pauses,
      nativeResponses: [{ text: "bridged via cindy" }],
      baseCandidates: (nativeModel) => [
        { kind: "acp", target: primaryA },
        { kind: "acp", target: stickyB },
        {
          kind: "native",
          candidate: {
            model: nativeModel,
            meta: { provider: "openai", providerName: "cindy", model: "gemini-4-neon" }
          }
        }
      ],
      onAcpTurn: async ({ threadId, wakeId, target, onBeforeFirstPersist }) => {
        acpCalls.push(target.modelRef);
        if (target.modelRef === primaryA.modelRef && failA) {
          throw new Error("quota exceeded");
        }
        if (target.modelRef === stickyB.modelRef && failB) {
          throw new Error("request timed out");
        }
        onBeforeFirstPersist?.();
        h.env.agentStore.appendMessage({
          threadId,
          role: "assistant",
          source: "self",
          wakeId,
          content: { type: "assistant", text: `reply from ${target.modelRef}`, endTurn: true }
        });
        return { stepCount: 1 };
      }
    });

    try {
      const send = async (text: string) => {
        const m = h.env.agentStore.appendMessage({
          threadId: h.thread.id,
          role: "user",
          source: "user",
          content: { type: "text", text }
        });
        await h.wakeAndWait(h.thread.id, "user", m.id);
      };

      // Turn 1: primary A fails -> sticky-locks on ACP B.
      await send("turn 1");
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)).toEqual({
        stickyModelRef: "droid/opus",
        stickyFromRef: "agy/gemini",
        activeFallbackRef: "droid/opus"
      });

      // Turn 2: sticky B times out while A is still failing -> native C answers AND releases sticky lock.
      failB = true;
      await send("turn 2");
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)).toEqual({
        stickyModelRef: null,
        stickyFromRef: "agy/gemini",
        activeFallbackRef: "cindy/gemini-4-neon"
      });

      // Turn 3: A is healthy again -> next wake tries primary A directly (not sticky B) and clears state.
      failA = false;
      failB = false;
      acpCalls.length = 0;
      await send("turn 3");
      expect(acpCalls).toEqual(["agy/gemini"]);
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)).toBeNull();

      // Turn 4: sticky on B again, then B fails while A is healthy -> returns directly to A with cleared state.
      failA = true;
      await send("turn 4");
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)?.stickyModelRef).toBe("droid/opus");
      failA = false;
      failB = true;
      await send("turn 5");
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)).toBeNull();
      const lastNotice = h.env.agentStore
        .getMessagesSince(h.thread.id, 0)
        .filter((m) => m.source === "model-switch")
        .map((m) => modelSwitchOf(m.content))
        .at(-1);
      expect(lastNotice).toMatchObject({
        fromRef: "droid/opus",
        toRef: "agy/gemini",
        sticky: false,
        returned: true
      });
    } finally {
      await h.mcpServer.dispose();
    }
  });

  test("multi-hop ACP fallback A -> B -> C -> B keeps sticky lock on B when primary A is still unavailable", async () => {
    const primaryA = makeAcpTarget("agy", "gemini", "agy");
    const fallbackB = makeAcpTarget("droid", "opus", "droid");
    const fallbackC = makeAcpTarget("codex", "astra", "codex");
    let failA = true;
    let failB = false;
    let failC = false;
    const acpCalls: string[] = [];

    const h = makeSchedulerHarness({
      baseCandidates: () => [
        { kind: "acp", target: primaryA },
        { kind: "acp", target: fallbackB },
        { kind: "acp", target: fallbackC }
      ],
      onAcpTurn: async ({ threadId, wakeId, target, onBeforeFirstPersist }) => {
        acpCalls.push(target.modelRef);
        if (target.modelRef === primaryA.modelRef && failA) throw new Error("quota exceeded");
        if (target.modelRef === fallbackB.modelRef && failB) throw new Error("503 Service Unavailable");
        if (target.modelRef === fallbackC.modelRef && failC) throw new Error("request timed out");
        onBeforeFirstPersist?.();
        h.env.agentStore.appendMessage({
          threadId,
          role: "assistant",
          source: "self",
          wakeId,
          content: { type: "assistant", text: `reply from ${target.modelRef}`, endTurn: true }
        });
        return { stepCount: 1 };
      }
    });

    try {
      const send = async (text: string) => {
        const m = h.env.agentStore.appendMessage({
          threadId: h.thread.id,
          role: "user",
          source: "user",
          content: { type: "text", text }
        });
        await h.wakeAndWait(h.thread.id, "user", m.id);
      };

      // Turn 1: A fails -> sticky on B.
      await send("turn 1");
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)?.stickyModelRef).toBe("droid/opus");

      // Turn 2: B fails while A is still failing -> sticky on C (stickyFromRef becomes B).
      failB = true;
      await send("turn 2");
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)).toEqual({
        stickyModelRef: "codex/astra",
        stickyFromRef: "droid/opus",
        activeFallbackRef: "codex/astra"
      });

      // Turn 3: C fails while A is STILL failing, B recovers -> must sticky-lock on B (not clear sticky!).
      failB = false;
      failC = true;
      await send("turn 3");
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)).toEqual({
        stickyModelRef: "droid/opus",
        stickyFromRef: "codex/astra",
        activeFallbackRef: "droid/opus"
      });

      // Turn 4: Next wake starts directly on sticky B without retrying failing A.
      acpCalls.length = 0;
      await send("turn 4");
      expect(acpCalls).toEqual(["droid/opus"]);

      // Turn 5: B fails once A recovers -> clears sticky back to true route primary A.
      failA = false;
      failB = true;
      await send("turn 5");
      expect(h.env.agentStore.getThreadFallbackState(h.thread.id)).toBeNull();
    } finally {
      await h.mcpServer.dispose();
    }
  });

  test("promoting a sticky ACP model to route primary still sticky-locks when it fails to the next ACP fallback, and an unpaused intermediate ACP does not clear an unlocked bridge", async () => {
    const targetA = makeAcpTarget("agy", "gemini", "agy");
    const targetB = makeAcpTarget("droid", "opus", "droid");
    let currentRoute: "b-primary" | "a-primary" = "b-primary";
    let failA = false;
    let failB = true;

    // Scenario 1: stickyModelRef already equals the promoted route primary B -> failing to A must sticky-lock on A.
    const h1 = makeSchedulerHarness({
      baseCandidates: () =>
        currentRoute === "b-primary"
          ? [{ kind: "acp", target: targetB }, { kind: "acp", target: targetA }]
          : [{ kind: "acp", target: targetA }, { kind: "acp", target: targetB }],
      onAcpTurn: async ({ threadId, wakeId, target, onBeforeFirstPersist }) => {
        if (target.modelRef === targetB.modelRef && failB) throw new Error("request timed out");
        if (target.modelRef === targetA.modelRef && failA) throw new Error("quota exceeded");
        onBeforeFirstPersist?.();
        h1.env.agentStore.appendMessage({
          threadId,
          role: "assistant",
          source: "self",
          wakeId,
          content: { type: "assistant", text: `reply from ${target.modelRef}`, endTurn: true }
        });
        return { stepCount: 1 };
      }
    });
    try {
      h1.env.agentStore.setThreadFallbackState(h1.thread.id, {
        stickyModelRef: "droid/opus",
        stickyFromRef: "agy/gemini",
        activeFallbackRef: "droid/opus"
      });
      const m = h1.env.agentStore.appendMessage({
        threadId: h1.thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Promoted primary fails to fallback" }
      });
      await h1.wakeAndWait(h1.thread.id, "user", m.id);
      expect(h1.env.agentStore.getThreadFallbackState(h1.thread.id)).toEqual({
        stickyModelRef: "agy/gemini",
        stickyFromRef: "droid/opus",
        activeFallbackRef: "agy/gemini"
      });
    } finally {
      await h1.mcpServer.dispose();
    }

    // Scenario 2: route [A, B, C(native)] — Step 1 A fails while B is paused -> C runs a tool call;
    // B unpauses before Step 2 and runs while A is still in failedRefs -> must NOT falsely report
    // C -> B as "primary recovered" or clear the bridge away from A.
    const pauses = new ModelPauses({ log: () => {} });
    pauses.pause(targetB.modelRef, { durationMs: 10 * 60_000, reason: "quota" });
    const nativeC = createMockLLM(
      [{ toolCalls: [{ toolCallId: "tc_step1", toolName: "record_note", args: {} }], finishReason: "tool-calls" }],
      { mode: "stream", modelId: "gemini-4-neon" }
    );
    env = freshStoresEnv();
    const mcpServer = new MandateMcpServer();
    const acpRunner = stub<AcpTurnRunner>({
      runTurn: async ({ threadId, wakeId, target, onBeforeFirstPersist }) => {
        if (target.modelRef === targetA.modelRef) throw new Error("quota exceeded");
        onBeforeFirstPersist?.();
        env!.agentStore.appendMessage({
          threadId,
          role: "assistant",
          source: "self",
          wakeId,
          content: { type: "assistant", text: "finished on intermediate B", endTurn: true }
        });
        return { stepCount: 1 };
      },
      dispose: async () => {}
    });
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      toolDispatcherForThread: () => ({
        registry: { tools: {} },
        dispatch: async () => {
          pauses.clearModel(targetB.modelRef);
          return { result: "ok" };
        }
      }),
      llmModel: nativeC,
      acpRunner,
      modelPauses: pauses,
      routePrimaryRefForThread: () => targetA.modelRef,
      turnCandidatesForThread: () => [
        { kind: "acp", target: targetA },
        { kind: "acp", target: targetB },
        {
          kind: "native",
          candidate: { model: nativeC, meta: { provider: "openai", providerName: "cindy", model: "gemini-4-neon" } }
        }
      ],
      providerDisplayName: (id) => id
    });
    const thread2 = env.agentStore.getOrCreateThread("personal", null);
    try {
      currentRoute = "a-primary";
      const m = env.agentStore.appendMessage({
        threadId: thread2.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Intermediate B unpauses mid-wake" }
      });
      await wakeAndWait(thread2.id, "user", m.id);
      const notices = env.agentStore
        .getMessagesSince(thread2.id, 0)
        .filter((msg) => msg.source === "model-switch")
        .map((msg) => modelSwitchOf(msg.content));
      expect(notices.some((n) => n?.returned && n.toRef === targetB.modelRef)).toBe(false);
      expect(env.agentStore.getThreadFallbackState(thread2.id)).toEqual({
        stickyModelRef: null,
        stickyFromRef: "agy/gemini",
        activeFallbackRef: "cindy/gemini-4-neon"
      });
    } finally {
      await mcpServer.dispose();
    }
  });

});
