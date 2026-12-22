import { expect, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { CacheSealer } from "../src/server/modules/agent/cache-seal/cache-sealer.js";
import { CacheSealLedger } from "../src/server/modules/agent/cache-seal/seal-ledger.js";
import {
  isPersonalLookupTool,
  PERSONAL_LOOKUP_NUDGE_THRESHOLDS,
  PersonalLookupNudgeTracker
} from "../src/server/modules/agent/personal-lookup-nudge.js";
import { prepareAiSdkMessages } from "../src/server/modules/agent/wake-message-adapter.js";
import type { ToolCallReview, ToolCallSpec, ToolDispatcher } from "../src/server/modules/agent/wake-loop.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { tempDir } from "./helpers/temp.js";
import { onCleanup } from "./helpers/cleanup.js";
import { testStore } from "./helpers/test-store.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("PersonalLookupNudgeTracker counts lookup tools (including deferred mcp) and emits soft nudges at 15 and 30", () => {
  expect(PERSONAL_LOOKUP_NUDGE_THRESHOLDS).toEqual([15, 30]);
  expect(isPersonalLookupTool({ toolName: "bash", args: { command: "ls" } })).toBe(true);
  expect(isPersonalLookupTool({ toolName: "read", args: { path: "/tmp/a" } })).toBe(true);
  expect(isPersonalLookupTool({ toolName: "mcp", args: { action: "list" } })).toBe(true);
  expect(isPersonalLookupTool({ toolName: "call_tool", args: { tool: "mcp", args: { action: "call" } } })).toBe(true);
  expect(isPersonalLookupTool({ toolName: "web_search", args: { query: "q" } })).toBe(true);
  expect(isPersonalLookupTool({ toolName: "web_fetch", args: { url: "https://example.com" } })).toBe(true);
  expect(isPersonalLookupTool({ toolName: "chat_history", args: { query: "q" } })).toBe(true);

  // Coordination and editing tools do not count toward lookup exploration nudges.
  for (const call of [
    { toolName: "threads", args: { action: "send" } },
    { toolName: "task_board", args: { action: "create" } },
    { toolName: "sticky_notes", args: { action: "add" } },
    { toolName: "alarms", args: { action: "schedule" } },
    { toolName: "canvas", args: { action: "write" } },
    { toolName: "subagent", args: { task: "delegate" } },
    { toolName: "write", args: { path: "/tmp/note.md" } },
    { toolName: "edit", args: { path: "/tmp/note.md" } },
    { toolName: "describe_tools", args: { tools: ["mcp"] } },
    { toolName: "call_tool", args: { tool: "settings", args: { action: "get" } } }
  ]) {
    expect(isPersonalLookupTool(call)).toBe(false);
  }

  const tracker = new PersonalLookupNudgeTracker();
  const nudges: Array<{ at: number; text: string }> = [];

  // Interleave coordination calls; only lookup calls advance the counter.
  for (let i = 1; i <= 35; i++) {
    expect(tracker.record({ toolName: "task_board", args: { action: "list" } })).toBeNull();
    const call = i % 3 === 0
      ? { toolName: "call_tool", args: { tool: "mcp", args: { action: "call" } } }
      : { toolName: "read", args: { path: `/tmp/f${i}` } };
    const note = tracker.record(call);
    if (note) nudges.push({ at: i, text: note });
  }

  expect(tracker.lookupCount).toBe(35);
  expect(nudges.map((n) => n.at)).toEqual([15, 30]);
  expect(nudges[0]!.text).toContain("[Mandate]");
  expect(nudges[0]!.text).toContain("15");
  expect(nudges[1]!.text).toContain("[Mandate]");
  expect(nudges[1]!.text).toContain("30");
  expect(nudges[0]!.text).not.toBe(nudges[1]!.text);
});

test("prepareAiSdkMessages appends toolResultNotes to text, error-text, json, and image results after truncation", () => {
  const store = testStore(tempDir("md-nudge-adapter-"));
  onCleanup(() => store.db.close());
  const agentStore = new AgentStore(store.db);
  const thread = agentStore.getOrCreatePersonalThread();

  agentStore.appendMessage({
    threadId: thread.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "inspect" }
  });
  agentStore.appendMessage({
    threadId: thread.id,
    role: "assistant",
    source: "self",
    content: {
      type: "assistant",
      text: "",
      toolCalls: [
        { toolCallId: "tc_text", toolName: "bash", args: {} },
        { toolCallId: "tc_err", toolName: "bash", args: {} },
        { toolCallId: "tc_json", toolName: "web_search", args: {} },
        { toolCallId: "tc_img", toolName: "read", args: {} }
      ]
    }
  });
  agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    content: { type: "tool_result", toolCallId: "tc_text", toolName: "bash", result: "x".repeat(40_000) }
  });
  agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    content: { type: "tool_result", toolCallId: "tc_err", toolName: "bash", isError: true, error: "command failed" }
  });
  agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    content: { type: "tool_result", toolCallId: "tc_json", toolName: "web_search", result: { hits: 2 } }
  });
  agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    content: {
      type: "tool_result",
      toolCallId: "tc_img",
      toolName: "read",
      result: {
        type: "view_image_result",
        message: "Viewed image: /tmp/a.png",
        image: {
          type: "image",
          id: "img_1",
          name: "a.png",
          displayPath: "/tmp/a.png",
          mediaType: "image/png",
          sizeBytes: 68,
          data: TINY_PNG_BASE64
        }
      }
    }
  });

  const notes = new Map<string, string>([
    ["tc_text", "[Mandate] text-nudge"],
    ["tc_err", "[Mandate] err-nudge"],
    ["tc_json", "[Mandate] json-nudge"],
    ["tc_img", "[Mandate] img-nudge"]
  ]);
  const active = agentStore.getActiveMessages(thread.id);
  const messages = prepareAiSdkMessages(active, {
    includeImages: true,
    imageDataDir: agentStore.dataDir(),
    toolResultNotes: notes
  });
  const toolParts = messages
    .filter((m) => m.role === "tool")
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((p) => p.type === "tool-result");

  const byId = new Map(toolParts.map((p) => [p.toolCallId, p.output]));
  expect(byId.get("tc_text")).toMatchObject({ type: "text" });
  expect((byId.get("tc_text") as { value: string }).value.endsWith("\n\n[Mandate] text-nudge")).toBe(true);

  expect(byId.get("tc_err")).toEqual({ type: "error-text", value: "command failed\n\n[Mandate] err-nudge" });
  expect(byId.get("tc_json")).toEqual({ type: "text", value: '{"hits":2}\n\n[Mandate] json-nudge' });

  const imgOut = byId.get("tc_img") as { type: string; value: Array<{ type: string; text?: string }> };
  expect(imgOut.type).toBe("content");
  expect(imgOut.value.some((p) => p.type === "file")).toBe(true);
  expect(imgOut.value.at(-1)).toEqual({ type: "text", text: "[Mandate] img-nudge" });
});

function serializedPrompt(call: { options: { prompt: unknown } }): string {
  return JSON.stringify(call.options.prompt);
}

test("native WakeScheduler injects soft lookup nudge on personal thread at 15 calls without mutating SQLite, ignores held calls, and resets per wake", async () => {
  const store = testStore(tempDir("md-nudge-native-personal-"));
  onCleanup(() => store.db.close());
  const agentStore = new AgentStore(store.db);

  const dispatcher: ToolDispatcher = {
    registry: { tools: {} },
    async dispatch(call) {
      return { result: `ok:${call.toolCallId}` };
    }
  };
  const toolReview: ToolCallReview = {
    async reviewStep(_tid, _wid, calls) {
      // Hold one bash call to verify rejected calls are not counted toward the 15-call threshold.
      return new Map(calls.filter((c) => c.toolCallId === "held_1").map((c) => [c.toolCallId, "Held by policy."]));
    }
  };

  // Wake 1: step 1 runs 14 lookups + 1 held lookup + 2 non-lookups (count = 14, no nudge yet),
  // step 2 runs the 15th lookup (triggers nudge on step 3's prompt), step 3 finishes.
  // Wake 2: step 1 runs 2 lookups (fresh counter -> no nudge on step 2's prompt), step 2 finishes.
  const step1Calls: ToolCallSpec[] = [
    ...Array.from({ length: 14 }, (_, i) => ({ toolCallId: `r_${i + 1}`, toolName: "read", args: { path: `/tmp/${i}` } })),
    { toolCallId: "held_1", toolName: "bash", args: { command: "echo held" } },
    { toolCallId: "coord_1", toolName: "threads", args: { action: "list" } },
    { toolCallId: "coord_2", toolName: "task_board", args: { action: "list" } }
  ];
  const llm = createMockLLM([
    { toolCalls: step1Calls, finishReason: "tool-calls" },
    { toolCalls: [{ toolCallId: "r_15", toolName: "call_tool", args: { tool: "mcp", args: { action: "call" } } }], finishReason: "tool-calls" },
    { text: "Wrapped up wake 1.", finishReason: "stop" },
    { toolCalls: [{ toolCallId: "w2_1", toolName: "read", args: { path: "/tmp/w2" } }], finishReason: "tool-calls" },
    { text: "Wrapped up wake 2.", finishReason: "stop" }
  ]);

  const { wakeAndWait } = createTestWakeScheduler({
    agentStore,
    buildSystemPrompt: () => "personal prompt",
    toolDispatcherForThread: () => dispatcher,
    llmModel: llm,
    toolReview
  });

  const personal = agentStore.getOrCreatePersonalThread();
  const u1 = agentStore.appendMessage({
    threadId: personal.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "first turn" }
  });
  await wakeAndWait(personal.id, "user", u1.id);

  // Step 2 (index 1) ran after 14 executed lookups -> no nudge yet.
  expect(serializedPrompt(llm.calls[1]!)).not.toContain("lookup/tool calls");
  // Step 3 (index 2) ran after the 15th lookup (deferred mcp) -> soft nudge is visible to the model.
  expect(serializedPrompt(llm.calls[2]!)).toContain("[Mandate] This personal-chat turn has made 15 lookup/tool calls");

  // Stored SQLite tool_result rows remain completely clean.
  const storedResults = agentStore.getMessagesSince(personal.id, 0).filter((m) => m.content.type === "tool_result");
  expect(storedResults.some((m) => JSON.stringify(m.content).includes("lookup/tool calls"))).toBe(false);

  // Wake 2 starts with a fresh counter and does not replay Wake 1's ephemeral nudge.
  const u2 = agentStore.appendMessage({
    threadId: personal.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "second turn" }
  });
  await wakeAndWait(personal.id, "user", u2.id);
  expect(serializedPrompt(llm.calls[3]!)).not.toContain("lookup/tool calls");
  expect(serializedPrompt(llm.calls[4]!)).not.toContain("lookup/tool calls");
});

test("native WakeScheduler does not inject personal lookup nudges on manager or side_chat threads", async () => {
  const store = testStore(tempDir("md-nudge-native-scopes-"));
  onCleanup(() => store.db.close());
  const agentStore = new AgentStore(store.db);

  const dispatcher: ToolDispatcher = {
    registry: { tools: {} },
    async dispatch() {
      return { result: "ok" };
    }
  };
  const sixteenReads = (prefix: string): ToolCallSpec[] =>
    Array.from({ length: 16 }, (_, i) => ({ toolCallId: `${prefix}_${i + 1}`, toolName: "read", args: { path: `/tmp/${i}` } }));

  const llm = createMockLLM([
    { toolCalls: sixteenReads("mgr"), finishReason: "tool-calls" },
    { text: "Manager done.", finishReason: "stop" },
    { toolCalls: sixteenReads("side"), finishReason: "tool-calls" },
    { text: "Side chat done.", finishReason: "stop" }
  ]);
  const { wakeAndWait } = createTestWakeScheduler({
    agentStore,
    buildSystemPrompt: () => "stub",
    toolDispatcherForThread: () => dispatcher,
    llmModel: llm
  });

  const mgr = agentStore.createManagerThread("Work");
  const mMsg = agentStore.appendMessage({ threadId: mgr.id, role: "user", source: "user", content: { type: "text", text: "go" } });
  await wakeAndWait(mgr.id, "user", mMsg.id);

  const side = agentStore.createSideChatThread();
  const sMsg = agentStore.appendMessage({ threadId: side.id, role: "user", source: "user", content: { type: "text", text: "go" } });
  await wakeAndWait(side.id, "user", sMsg.id);

  for (const call of llm.calls) {
    expect(serializedPrompt(call)).not.toContain("lookup/tool calls");
  }
});

test("MandateMcpServer appends personal lookup nudges on 15th and 30th ACP lookup calls while keeping persisted outcomes clean", async () => {
  const server = new MandateMcpServer();
  onCleanup(() => {
    void server.dispose();
  });

  let callCount = 0;
  const dispatcher: ToolDispatcher = {
    registry: { tools: {} },
    async dispatch(call) {
      callCount++;
      if (call.toolName === "read" && (call.args as { image?: boolean }).image) {
        return {
          result: {
            type: "view_image_result",
            message: "Viewed image: /tmp/shot.png",
            image: {
              type: "image",
              id: "img_mcp",
              name: "shot.png",
              displayPath: "/tmp/shot.png",
              mediaType: "image/png",
              sizeBytes: 68,
              data: TINY_PNG_BASE64
            }
          }
        };
      }
      if ((call.args as { fail?: boolean }).fail) {
        return { isError: true, error: "command failed" };
      }
      return { result: `res_${callCount}` };
    }
  };

  const { token } = server.registerSession({
    threadId: "thr_personal_acp",
    getDefinitions: () => [],
    getDispatcher: () => dispatcher,
    getToolScope: () => ({ kind: "manager", managerDir: "/tmp", projectWorkingDirs: [] }),
    spoolResults: false
  });

  const persisted: unknown[] = [];
  const lookupNudge = new PersonalLookupNudgeTracker();
  server.bindTurn(token, {
    wakeId: "wake_acp_1",
    threadScope: "personal",
    lookupNudge,
    toolReview: {
      async reviewStep(_tid, _wid, calls) {
        return new Map(
          calls
            .filter((c) => (c.args as { hold?: boolean }).hold)
            .map((c) => [c.toolCallId, "Held by review."])
        );
      }
    },
    onToolExecuted: (ev) => persisted.push(ev.outcome)
  });

  // Held call and coordination call must not count.
  const heldRes = await server.invokeSessionTool(token, "bash", { hold: true });
  expect(heldRes.isError).toBe(true);
  const coordRes = await server.invokeSessionTool(token, "threads", { action: "list" });
  expect(coordRes.isError).toBe(false);
  expect(lookupNudge.lookupCount).toBe(0);

  // 14 lookup calls (mix of bash and deferred mcp) -> no nudge yet.
  for (let i = 1; i <= 14; i++) {
    const res = i % 2 === 0
      ? await server.invokeSessionTool(token, "call_tool", { tool: "mcp", args: { action: "call" } })
      : await server.invokeSessionTool(token, "bash", { command: `echo ${i}` });
    expect(res.isError).toBe(false);
    expect(JSON.stringify(res.content)).not.toContain("lookup/tool calls");
  }

  // 15th lookup call returns an image: nudge is appended to the text block and the image block stays intact.
  const fifteenth = await server.invokeSessionTool(token, "read", { image: true });
  expect(fifteenth.isError).toBe(false);
  expect(fifteenth.content).toHaveLength(2);
  expect(fifteenth.content[0]).toMatchObject({ type: "text" });
  expect((fifteenth.content[0] as { type: "text"; text: string }).text).toContain("Viewed image: /tmp/shot.png");
  expect((fifteenth.content[0] as { type: "text"; text: string }).text).toContain("15 lookup/tool calls");
  expect(fifteenth.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });

  // Calls 16..29 -> no nudge.
  for (let i = 16; i <= 29; i++) {
    const res = await server.invokeSessionTool(token, "read", { path: `/tmp/${i}` });
    expect(JSON.stringify(res.content)).not.toContain("lookup/tool calls");
  }

  // 30th lookup call returns an error: stage-2 nudge is appended cleanly without changing isError.
  const thirtieth = await server.invokeSessionTool(token, "bash", { fail: true });
  expect(thirtieth.isError).toBe(true);
  expect((thirtieth.content[0] as { type: "text"; text: string }).text).toContain("command failed");
  expect((thirtieth.content[0] as { type: "text"; text: string }).text).toContain("30 lookup/tool calls");

  // 31st call -> no more nudges.
  const thirtyFirst = await server.invokeSessionTool(token, "read", { path: "/tmp/31" });
  expect(JSON.stringify(thirtyFirst.content)).not.toContain("lookup/tool calls");

  // Persisted outcomes passed to onToolExecuted never contain the ephemeral nudge text.
  expect(persisted.some((o) => JSON.stringify(o).includes("lookup/tool calls"))).toBe(false);
});

test("stepPromptFor includes active personal-wake lookup nudges for mid-wake cache sealing and excuses open seals if the wake ends before the next step", async () => {
  const store = testStore(tempDir("md-nudge-cache-seal-"));
  onCleanup(() => store.db.close());
  const agentStore = new AgentStore(store.db);

  let releaseSlowTool!: () => void;
  let slowToolStarted!: () => void;
  const slowStarted = new Promise<void>((resolve) => { slowToolStarted = resolve; });
  const slowGate = new Promise<void>((resolve) => { releaseSlowTool = resolve; });

  const dispatcher: ToolDispatcher = {
    registry: { tools: {} },
    async dispatch(call) {
      if (call.toolCallId === "slow_16") {
        slowToolStarted();
        await slowGate;
      }
      return { result: `ok:${call.toolCallId}` };
    }
  };

  const fifteenReads: ToolCallSpec[] = Array.from({ length: 15 }, (_, i) => ({
    toolCallId: `r_${i + 1}`,
    toolName: "read",
    args: { path: `/tmp/${i}` }
  }));
  const llm = createMockLLM([
    { toolCalls: fifteenReads, finishReason: "tool-calls" },
    { toolCalls: [{ toolCallId: "slow_16", toolName: "bash", args: { command: "sleep 1" } }], finishReason: "tool-calls" },
    { text: "Done.", finishReason: "stop" }
  ]);

  const clearedThreads: string[] = [];
  const { scheduler, wakeAndWait } = createTestWakeScheduler({
    agentStore,
    buildSystemPrompt: () => "personal prompt",
    toolDispatcherForThread: () => dispatcher,
    llmModel: llm,
    cacheSeal: {
      shortMarksFor: () => false,
      noteCallStarted: () => {},
      noteStepSucceeded: () => {},
      noteStepFailed: () => {},
      noteStepNotCalled: () => {},
      noteEphemeralPrefixCleared: (tid) => { clearedThreads.push(tid); }
    }
  });

  const personal = agentStore.getOrCreatePersonalThread();
  const u1 = agentStore.appendMessage({
    threadId: personal.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "investigate" }
  });

  const wakePromise = wakeAndWait(personal.id, "user", u1.id);
  await slowStarted;

  // While the 16th tool runs mid-wake, stepPromptFor (used by cache-seal) must include the
  // exact same active-wake lookup nudge so the sealed prefix matches step 3's prompt.
  const midWakeSealPrompt = await scheduler.stepPromptFor(personal.id, { pendingResults: true });
  expect(JSON.stringify(midWakeSealPrompt.messages)).toContain("[Mandate] This personal-chat turn has made 15 lookup/tool calls");
  expect(clearedThreads).toEqual([]);

  releaseSlowTool();
  await wakePromise;

  // Once the wake finishes, wake-local notes are cleared and cache-seal is notified.
  expect(clearedThreads).toEqual([personal.id]);
  const postWakeSealPrompt = await scheduler.stepPromptFor(personal.id, { pendingResults: true });
  expect(JSON.stringify(postWakeSealPrompt.messages)).not.toContain("lookup/tool calls");
});

test("CacheSealer does not enter a prefix_changed pause after a mid-wake seal on a nudged personal wake (both continuing and canceled)", async () => {
  for (const cancelAfterSeal of [false, true]) {
    const store = testStore(tempDir(`md-nudge-sealer-${cancelAfterSeal ? "cancel" : "cont"}-`));
    onCleanup(() => store.db.close());
    const agentStore = new AgentStore(store.db);

    let nowMs = 1_000_000;
    const timers: Array<{ fn: () => void }> = [];
    const ledger = new CacheSealLedger(() => nowMs);
    const box: { stepPromptFor?: (tid: string) => Promise<import("../src/server/modules/agent/wake-loop.js").StepPrompt> } = {};
    let sealFinished!: () => void;
    const sealDone = new Promise<void>((resolve) => { sealFinished = resolve; });

    const sealer = new CacheSealer({
      now: () => nowMs,
      setTimer: (fn) => {
        const entry = { fn };
        timers.push(entry);
        return { cancel: () => { const i = timers.indexOf(entry); if (i >= 0) timers.splice(i, 1); } };
      },
      ledger,
      threadSealable: (tid) => agentStore.getThreadById(tid) !== null,
      stepPromptFor: (tid) => box.stepPromptFor!(tid),
      sendSeal: async () => {
        nowMs += 500;
        const result = {
          ok: true as const,
          cacheReadTokens: 10_000,
          cacheWriteTokens: 500,
          cacheWrite1h: 500,
          outputTokens: 1,
          finishedAt: nowMs
        };
        queueMicrotask(() => sealFinished());
        return result;
      }
    });
    onCleanup(() => sealer.dispose());

    let slowToolStarted!: () => void;
    let releaseSlowTool!: () => void;
    const slowStarted = new Promise<void>((resolve) => { slowToolStarted = resolve; });
    const slowGate = new Promise<void>((resolve) => { releaseSlowTool = resolve; });

    const dispatcher: ToolDispatcher = {
      registry: { tools: {} },
      async dispatch(call, ctx) {
        if (call.toolCallId === "slow_16") {
          slowToolStarted();
          await Promise.race([
            slowGate,
            new Promise<void>((resolve) => ctx.signal?.addEventListener("abort", () => resolve(), { once: true }))
          ]);
        }
        return { result: `ok:${call.toolCallId}` };
      }
    };

    const claudeMeta = {
      provider: "anthropic",
      providerType: "custom",
      providerName: "provider-1",
      model: "anthropic/claude-sonnet-5-5",
      reasoningEffort: "high" as const
    };
    const fifteenReads: ToolCallSpec[] = Array.from({ length: 15 }, (_, i) => ({
      toolCallId: `r_${i + 1}`,
      toolName: "read",
      args: { path: `/tmp/${i}` }
    }));
    const usage = { promptTokens: 10_000, completionTokens: 20, cacheReadTokens: 9_000, cacheWriteTokens: 1_000 };
    const llm = createMockLLM([
      { toolCalls: fifteenReads, finishReason: "tool-calls", usage },
      { toolCalls: [{ toolCallId: "slow_16", toolName: "bash", args: { command: "sleep 1" } }], finishReason: "tool-calls", usage },
      { text: "Finished.", finishReason: "stop", usage }
    ], { provider: "anthropic.messages", modelId: claudeMeta.model });

    const { scheduler, wakeAndWait } = createTestWakeScheduler({
      agentStore,
      buildSystemPrompt: () => "personal prompt",
      toolDispatcherForThread: () => dispatcher,
      llmModel: llm,
      llmForThread: () => ({ model: llm, candidates: [{ model: llm, meta: claudeMeta }] }),
      cacheSeal: sealer
    });
    box.stepPromptFor = (tid) => scheduler.stepPromptFor(tid, { pendingResults: true });

    const personal = agentStore.getOrCreatePersonalThread();
    const u1 = agentStore.appendMessage({
      threadId: personal.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "look up" }
    });
    const wake1 = wakeAndWait(personal.id, "user", u1.id);
    await slowStarted;

    // Trigger the scheduled mid-wake cache seal while slow_16 is running.
    expect(timers.length).toBe(1);
    nowMs += 270_000;
    timers.shift()!.fn();
    await sealDone;
    await new Promise((resolve) => setTimeout(resolve, 10));

    if (cancelAfterSeal) {
      const activeWake = agentStore.getRunningWakeForThread(personal.id);
      expect(activeWake).not.toBeNull();
      scheduler.cancelWake(activeWake!.id);
      await wake1;

      // Subsequent wake has no ephemeral nudge; open seal was excused so no prefix_changed pause occurs.
      const u2 = agentStore.appendMessage({
        threadId: personal.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "next turn" }
      });
      await wakeAndWait(personal.id, "user", u2.id);
    } else {
      releaseSlowTool();
      await wake1;
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sealer.pauses()).toEqual([]);
  }
});
