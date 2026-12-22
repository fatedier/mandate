import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { LanguageModel } from "ai";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { PageStore } from "../src/server/modules/page/page-store.js";
import { PagePublisher } from "../src/server/modules/page/page-publisher.js";
import type { AgentPageStateDto } from "../src/shared/api-contracts.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { createMockLLM, createScriptedStreamLLM } from "./helpers/mock-llm.js";
import { stub } from "./helpers/typed.js";
import { waitUntil } from "./helpers/wait.js";
import { testShellRunner } from "./helpers/shell-runner.js";
import { tempDir } from "./helpers/temp.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { createWebTools } from "../src/server/modules/web/web-tools.js";
import { DEFAULT_CONFIG } from "../src/server/config/defaults.js";
import { allMessages } from "./helpers/thread-messages.js";

// Personal agent's page subagent in the real runtime: its prompt, its tools, its
// queue and its quiet result. Only the models are the test's; a child is
// given its model by its task's title, and one given none hangs until stopped.

function scene(prefix: string) {
  const env = freshStoresEnv(prefix);
  const events: Array<{ event: string; data: unknown }> = [];
  const sse = stub<AgentSseEmitter>({ emit: (event: string, data: unknown) => { events.push({ event, data }); }, addSink: () => () => {} });
  const pageDir = path.join(env.dir, "agent", "page");
  fs.mkdirSync(pageDir, { recursive: true });
  const pageStore = new PageStore(env.store.db);
  const publisher = new PagePublisher({
    store: pageStore,
    agentStore: env.agentStore,
    pageDir,
    personalThreadId: () => env.agentStore.openPersonalThread()?.id ?? null,
    applySources: () => ({ names: null, error: null }),
    sourcesFile: () => "[]\n",
    sse
  });
  const runtime = testAgentRuntime(env, {
    commandRunner: testShellRunner(tempDir("shell-home-")),
    ready: Promise.resolve(),
    sse,
    page: { dir: pageDir, publisher },
    // Web search on, so its tool is offered (nothing here calls it).
    web: createWebTools({ getConfig: () => ({ ...structuredClone(DEFAULT_CONFIG), webSearch: { use: "exa", kinds: { exa: { apiKey: "k" } } } }) })
  });
  const children = new Map<string, LanguageModel>();
  const parents = new Map<string, LanguageModel>();
  const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  deps.llmForThread = (threadId) => {
    const thread = env.agentStore.getThreadById(threadId);
    if (thread?.scope === "subagent") {
      const title = thread.scopeId ? runtime.backgroundTasks.get(thread.scopeId)?.title : undefined;
      return { model: (title ? children.get(title) : undefined) ?? createScriptedStreamLLM([[{ type: "hang" }]]) };
    }
    const model = parents.get(threadId);
    if (!model) throw new Error(`no model for thread ${threadId}`);
    return { model };
  };
  deps.llmCallRecorder = undefined;
  deps.buildRuntimeContext = () => null;
  deps.buildInitialContext = () => null;
  deps.beforeModelCallHook = undefined;
  deps.supportsInputForThread = () => true;
  deps.supportsToolResultImagesForThread = () => true;
  const personal = env.agentStore.getOrCreatePersonalThread();
  const threadIds = () => (env.store.db.prepare("select id from agent_threads").all() as Array<{ id: string }>).map((r) => r.id);
  return {
    env, runtime, deps, events, pageDir, pageStore, personal,
    childModel: (title: string, model: LanguageModel) => { children.set(title, model); },
    parentModel: (threadId: string, model: LanguageModel) => { parents.set(threadId, model); },
    startPage: (title: string) => runtime.subagents.start({ parentThreadId: personal.id, title, task: `Do this: ${title}.`, type: "page" }),
    mailbox: (threadId: string) => env.store.db
      .prepare("select source, content, trigger_turn from agent_mailbox where thread_id = ? order by rowid")
      .all(threadId) as Array<{ source: string; content: string; trigger_turn: number }>,
    wakesOf: (threadId: string) =>
      env.store.db.prepare("select reason, status from agent_wakes where thread_id = ? order by rowid").all(threadId) as Array<{ reason: string; status: string }>,
    pageStates: () => events.filter((e) => e.event === "agentPageUpdated").map((e) => (e.data as { state: AgentPageStateDto }).state),
    async close() {
      for (const status of ["queued", "running"] as const) {
        for (const task of runtime.backgroundTasks.listOpen().filter((t) => t.status === status)) runtime.subagents.stop(task.id, "agent");
      }
      try {
        await waitUntil(() => threadIds().every((id) => !runtime.wakeScheduler.isThreadBusy(id)), { label: "every wake to end" });
      } finally {
        runtime.dispose();
        env.cleanup();
      }
    }
  };
}

/** The model's first call waits until `gate` opens. */
function heldUntil<T extends LanguageModelV3>(gate: Promise<void>, model: T): T {
  const stream = model.doStream.bind(model);
  let first = true;
  model.doStream = async (options) => {
    if (first) { first = false; await gate; }
    return stream(options);
  };
  return model;
}

/** A child that writes site/index.html; one that finds a page there reads it first, as write asks. */
const writesPage = (pageDir: string, html: string, reply: string, { readFirst = false } = {}) => createMockLLM([
  ...(readFirst ? [{ toolCalls: [{ toolCallId: "r1", toolName: "read", args: { path: path.join(pageDir, "site", "index.html") } }] }] : []),
  { toolCalls: [{ toolCallId: "w1", toolName: "write", args: { path: path.join(pageDir, "site", "index.html"), content: html } }] },
  { text: reply }
]);

test("a user's message landing mid-turn makes the turn one that answers them: its page subagent wakes the personal agent", async () => {
  const s = scene("md-page-subagent-midturn-");
  try {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    s.parentModel(s.personal.id, heldUntil(gate, createMockLLM([
      { toolCalls: [{ toolCallId: "l1", toolName: "list_tasks", args: {} }] },
      { toolCalls: [{ toolCallId: "c1", toolName: "subagent", args: { title: "Usage first", task: "Move usage up.", type: "page" } }] },
      { text: "On it." },
      { text: "Done." }
    ])));
    s.childModel("Usage first", writesPage(s.pageDir, "<h1>Usage</h1>", "Moved it."));
    const own = noticeWake(s, "Thread \"Docs\": MR merged.");
    // While its first step waits, the user writes: queued, taken in before the next step.
    s.runtime.userMessageQueue.submitThreadUserMessage({ threadId: s.personal.id, content: "Put usage at the top.", source: "user" });
    open();
    await waitUntil(() => s.env.agentStore.getWakeById(own)?.status === "finished");
    await waitUntil(() => s.runtime.backgroundTasks.listOpen().length === 0 && s.pageStore.latest() !== null, { label: "its page subagent to end" });
    expect(toolReply(s, s.personal.id, "c1")).toContain("wakes you, so you can tell the user");
    await waitUntil(() => s.wakesOf(s.personal.id).some((w) => w.reason === "subagent-result") && !s.runtime.wakeScheduler.isThreadBusy(s.personal.id), { label: "The personal agent woken for the result" });
  } finally { await s.close(); }
});

/** The personal agent woken by a thread's news, as the runtime wakes it: its notice
 *  waits in its mailbox. Not the user: nobody waits on what it does. */
function noticeWake(s: ReturnType<typeof scene>, text: string): string {
  s.env.agentStore.enqueueMailboxMessage({ threadId: s.personal.id, role: "user", source: "thread-notice", content: { type: "text", text: `[Thread notice] ${text}` } });
  return s.runtime.wakeScheduler.wake(s.personal.id, "thread-notice", null)!;
}

/** What a tool call of a thread returned, as its message says. */
function toolReply(s: ReturnType<typeof scene>, threadId: string, toolCallId: string): string {
  const row = allMessages(s.env.agentStore, threadId).find((m) => m.content.type === "tool_result" && m.content.toolCallId === toolCallId);
  const result = row && row.content.type === "tool_result" ? row.content.result as { message?: string } : null;
  return result?.message ?? "";
}

test("a queued page subagent the personal agent stops ends quietly; a running one is no wait of the personal agent's", async () => {
  const s = scene("md-page-subagent-stop-");
  try {
    const running = s.startPage("Runs and hangs");
    const queued = s.startPage("Never runs");
    expect(s.runtime.subagents.stop(queued.task.id, "agent", s.personal.id)?.status).toBe("stopped");
    expect(s.mailbox(s.personal.id).filter((m) => m.source === "page-result")).toStrictEqual([]);
    expect(s.env.store.db.prepare("select count(*) as n from agent_page_writes where task_id = ?").get(queued.task.id)).toEqual({ n: 0 });
    // A page subagent wakes nobody, so the personal agent waits on none.
    expect(s.runtime.pendingMonitors(s.personal.id).monitors).toStrictEqual([]);
    expect(s.runtime.backgroundTasks.get(running.task.id)?.status).toBe("running");
    // Its steps are filed apart in Activity: under page_subagent_step, with the personal agent's thread.
    expect(s.deps.stepRecordingForThread?.(running.task.childThreadId!)).toEqual({ purpose: "page_subagent_step", metadata: { parentThreadId: s.personal.id } });
  } finally { await s.close(); }
});
