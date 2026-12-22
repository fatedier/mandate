import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { LanguageModel } from "ai";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { SUBAGENT_LIMITS, type BackgroundTaskDto } from "../src/shared/api-contracts.js";
import { formatSubagentDuration } from "../src/shared/subagent-messages.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { createMockLLM, createScriptedStreamLLM } from "./helpers/mock-llm.js";
import { stub } from "./helpers/typed.js";
import { waitUntil } from "./helpers/wait.js";
import { testShellRunner } from "./helpers/shell-runner.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { allMessages } from "./helpers/thread-messages.js";

// The real runtime: its tools, wakes, hooks and mail, as in
// tests/agent-runtime-recovery.test.ts. Only the models and the prompts are
// the test's, so nothing reaches a provider. A parent's model is given by its
// thread, a child's by its task's title; a child given none hangs until it is
// stopped.

function scene(prefix: string, before: (env: ReturnType<typeof freshStoresEnv>) => void = () => {}) {
  const env = freshStoresEnv(prefix);
  before(env);
  const events: Array<{ event: string; data: unknown }> = [];
  // Background commands run through an isolated shell, never the user's.
  const shellHome = fs.mkdtempSync(path.join(env.dir, "shell-home-"));
  const commandRunner = testShellRunner(shellHome);
  const runtime = testAgentRuntime(env, {
    commandRunner,
    ready: Promise.resolve(),
    sse: stub<AgentSseEmitter>({ emit: (event: string, data: unknown) => { events.push({ event, data }); }, addSink: () => () => {} })
  });
  const parents = new Map<string, LanguageModel>();
  const children = new Map<string, LanguageModel>();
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
  deps.buildSystemPrompt = () => "test";
  deps.buildRuntimeContext = () => null;
  deps.buildInitialContext = () => null;
  deps.beforeModelCallHook = undefined;
  deps.supportsInputForThread = () => true;
  deps.supportsToolResultImagesForThread = () => true;
  const gates: Array<() => void> = [];
  const threadIds = () => (env.store.db.prepare("select id from agent_threads").all() as Array<{ id: string }>).map((r) => r.id);
  return {
    env, runtime, deps, events,
    parentModel: (threadId: string, model: LanguageModel) => { parents.set(threadId, model); },
    childModel: (title: string, model: LanguageModel) => { children.set(title, model); },
    /** A promise the test opens; close() opens any left shut. */
    gate: () => {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => { open = resolve; });
      gates.push(open);
      return { promise, open };
    },
    start: (parentThreadId: string, title: string) =>
      runtime.subagents.start({ parentThreadId, title, task: `Do this: ${title}.` }).task,
    task: (id: string) => runtime.backgroundTasks.get(id),
    wakesOf: (threadId: string) =>
      env.store.db.prepare("select reason, status from agent_wakes where thread_id = ? order by rowid").all(threadId) as Array<{ reason: string; status: string }>,
    results: (threadId: string) => allMessages(env.agentStore, threadId).filter((m) => m.source === "subagent-result"),
    toolResult: (threadId: string, toolCallId: string): unknown => {
      for (const m of allMessages(env.agentStore, threadId)) {
        if (m.content.type === "tool_result" && m.content.toolCallId === toolCallId) return m.content.result ?? m.content.error;
      }
      return undefined;
    },
    taskStatuses: (taskId: string) => events
      .filter((e) => e.event === "backgroundTaskChanged" && (e.data as { task: BackgroundTaskDto }).task.id === taskId)
      .map((e) => (e.data as { task: BackgroundTaskDto }).task.status),
    idle: () => threadIds().every((id) => !runtime.wakeScheduler.isThreadBusy(id)),
    async close() {
      for (const open of gates) open();
      // Stopped by their own agent: nobody is told, so nothing more wakes.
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

const durationOf = (task: BackgroundTaskDto) => Date.parse(task.finishedAt!) - Date.parse(task.startedAt ?? task.createdAt);
test("stop_task in the agent's own turn stops its subagent; no result follows and the agent is not woken again", async () => {
  const s = scene("md-subagents-stop-task-");
  try {
    const parent = s.env.agentStore.createManagerThread("Release");
    // Empty until the first call's result is stored.
    const startedId = () => (s.toolResult(parent.id, "c1") as { taskId: string } | undefined)?.taskId ?? "";
    s.parentModel(parent.id, createMockLLM([
      { toolCalls: [{ toolCallId: "c1", toolName: "subagent", args: { title: "Wrong brief", task: "Map the cache layer." } }] },
      // Read when the model is called: by then the first call's result is stored.
      { get toolCalls() { return [{ toolCallId: "c2", toolName: "stop_task", args: { taskId: startedId() } }]; } },
      { text: "Stopped it; I will start one with a better brief." }
    ]));
    const ask = s.env.agentStore.appendMessage({ threadId: parent.id, role: "user", source: "user", content: { type: "text", text: "Map the cache layer." } });
    s.runtime.wakeScheduler.wake(parent.id, "user", ask.id);
    await waitUntil(() => s.task(startedId())?.status === "stopped" && s.idle());
    expect(s.toolResult(parent.id, "c2")).toEqual({ stopped: true, message: "Stopped the subagent “Wrong brief”." });
    expect(s.task(startedId())?.stoppedBy).toBe("agent");
    expect(s.results(parent.id)).toEqual([]);
    expect(s.env.agentStore.queuedMailboxSources(parent.id)).toEqual([]);
    expect(s.wakesOf(parent.id)).toEqual([{ reason: "user", status: "finished" }]);
  } finally { await s.close(); }
});

test("a parent archived while its subagents run gets no result, and none of its queued ones start: they end stopped by the archive", async () => {
  const s = scene("md-subagents-archived-");
  try {
    const parent = s.env.agentStore.createManagerThread("Release");
    const runs = Array.from({ length: 7 }, (_, i) => s.start(parent.id, `Job ${i + 1}`));
    await waitUntil(() => runs.slice(0, 6).every((t) => s.env.agentStore.getRunningWakeForThread(t.childThreadId!)));
    s.env.agentStore.archiveThread(parent.id);
    s.runtime.wakeScheduler.cancelWake(s.env.agentStore.getRunningWakeForThread(runs[0]!.childThreadId!)!.id);
    await waitUntil(() => s.task(runs[0]!.id)?.status === "stopped");
    expect(s.env.store.db.prepare("select count(*) as n from agent_mailbox where thread_id = ?").get(parent.id)).toEqual({ n: 0 });
    expect(s.task(runs[6]!.id)).toMatchObject({ status: "stopped", stoppedBy: "archive", startedAt: null });
  } finally { await s.close(); }
});

test("a child's failed wake fails its run with the reason its parent reads: the model error as recorded, a repeated failing call, replies cut off at the output limit", async () => {
  const s = scene("md-subagents-failures-");
  try {
    const cases = [
      { title: "Errors out", model: createMockLLM([{ error: new Error("invalid tool schema") }]) },
      { title: "Keeps failing", model: createMockLLM([1, 2, 3, 4, 5].map((n) => ({ toolCalls: [{ toolCallId: `r${n}`, toolName: "read", args: { path: "notes.md" } }] }))) },
      { title: "Cut off", model: createMockLLM([1, 2, 3].map(() => ({ text: "The call sites are", finishReason: "length" as const }))) }
    ];
    const runs = cases.map((c, i) => {
      const parent = s.env.agentStore.createManagerThread(`Thread ${i + 1}`);
      s.parentModel(parent.id, createMockLLM([{ text: "Noted." }]));
      s.childModel(c.title, c.model);
      return s.start(parent.id, c.title);
    });
    await waitUntil(() => runs.every((t) => s.wakesOf(t.parentThreadId)[0]?.status === "finished"));
    const ended = runs.map((t) => s.task(t.id)!);
    const childWakes = runs.map((t) => s.env.agentStore.getLatestWakeForThread(t.childThreadId!)!);
    expect(childWakes.map((w) => w.status)).toEqual(["error", "stuck", "finished"]);
    expect(ended.map((t) => [t.status, t.error])).toEqual([
      ["failed", childWakes[0]!.errorMessage],
      ["failed", "it kept repeating a failing call"],
      ["failed", "its replies kept reaching the output token limit"]
    ]);
    expect(s.runtime.backgroundTasks.replyOf(ended[2]!.id)).toBe("The call sites are");
    const firstLine = (i: number) => {
      const content = s.results(runs[i]!.parentThreadId)[0]!.content;
      return content.type === "text" ? content.text.split("\n")[0] : "";
    };
    expect(firstLine(1)).toBe(`[Subagent result] “Keeps failing”: failed after ${formatSubagentDuration(durationOf(ended[1]!))}: it kept repeating a failing call.`);
    expect(firstLine(2)).toBe(`[Subagent result] “Cut off”: failed after ${formatSubagentDuration(durationOf(ended[2]!))}: its replies kept reaching the output token limit.`);
  } finally { await s.close(); }
});

test("a manager lists its background command and stops it with its tools; its first context names it; nobody is told of the stop", async () => {
  const s = scene("md-bgcmd-runtime-list-stop-");
  try {
    const parent = s.env.agentStore.createManagerThread("Release");
    const task = await s.runtime.commands.start({ parentThreadId: parent.id, command: "sleep 30", title: "Wait for CI", cwd: s.env.dir, owner: { kind: "global" } });
    const model = createMockLLM([
      { toolCalls: [{ toolCallId: "l1", toolName: "list_tasks", args: {} }, { toolCallId: "s1", toolName: "stop_task", args: { taskId: task.id } }] },
      { text: "Stopped the wait." }
    ]);
    s.parentModel(parent.id, model);
    const ask = s.env.agentStore.appendMessage({ threadId: parent.id, role: "user", source: "user", content: { type: "text", text: "Stop waiting for CI." } });
    const wake = s.runtime.wakeScheduler.wake(parent.id, "user", ask.id)!;
    await waitUntil(() => s.env.agentStore.getWakeById(wake)?.status === "finished" && !s.runtime.wakeScheduler.isThreadBusy(parent.id));
    expect(JSON.stringify(model.streamCalls[0]!.prompt)).toContain(`- ${task.id} · Command · Wait for CI · \`sleep 30\` · running`);
    expect(s.toolResult(parent.id, "l1")).toEqual({ tasks: [expect.objectContaining({ taskId: task.id, kind: "command", title: "Wait for CI", status: "running", command: "sleep 30" })] });
    expect(s.toolResult(parent.id, "s1")).toEqual({ stopped: true, message: "Stopped the background command “Wait for CI”." });
    await waitUntil(() => s.task(task.id)?.status === "stopped");
    expect(s.task(task.id)).toMatchObject({ stoppedBy: "agent" });
    expect(allMessages(s.env.agentStore, parent.id).filter((m) => m.source === "command-result")).toEqual([]);
  } finally { await s.close(); }
});

test("a long subagent reply spools its complete text to the parent's tool-output dir and sends a leading excerpt to the parent model", async () => {
  const s = scene("md-subagents-spool-");
  try {
    const projectId = seedProject(s.env.projects, { name: "project-1", workingDir: s.env.dir });
    const workerId = seedWorker(s.env.workers, projectId, { name: "Audit worker" });
    const workerParent = s.env.agentStore.getOrCreateThread("worker", workerId);
    const fullReply = `SUMMARY: key findings up front.\n${"A".repeat(SUBAGENT_LIMITS.replyMaxChars + 2_500)}\nTAIL-MARKER-PAST-20K`;

    s.parentModel(workerParent.id, createMockLLM([{ text: "Received the spooled summary." }]));
    s.childModel("Deep audit", createMockLLM([{ text: fullReply }]));

    const task = s.start(workerParent.id, "Deep audit");
    await waitUntil(() => s.wakesOf(workerParent.id)[0]?.status === "finished");

    const [result] = s.results(workerParent.id);
    expect(result?.content.type).toBe("text");
    if (result?.content.type !== "text") throw new Error("expected text");

    // Model-visible mail carries only the leading inline excerpt plus the spool path.
    expect(result.content.text).toContain(`[Cut: the first ${SUBAGENT_LIMITS.inlineReplyMaxChars.toLocaleString("en-US")} of ${fullReply.length.toLocaleString("en-US")} characters. The whole text: `);
    expect(result.content.text).toContain("SUMMARY: key findings up front.");
    expect(result.content.text).not.toContain("TAIL-MARKER-PAST-20K");
    expect(result.content.text.length).toBeLessThan(SUBAGENT_LIMITS.inlineReplyMaxChars + 500);

    // The spooled file lives under the worker's project tool-output dir and keeps the complete untruncated reply (> 20k).
    const pathMatch = /The whole text: ([^\]]+)\]/.exec(result.content.text);
    expect(pathMatch?.[1]).toBeTruthy();
    const spoolPath = pathMatch![1]!;
    expect(spoolPath).toContain(path.join("projects", projectId, "tool-output", workerParent.id));
    expect(fs.readFileSync(spoolPath, "utf8")).toBe(fullReply);

    // The UI card metadata & task row keep the non-cut card reply (bounded by replyMaxChars).
    const meta = result.content.metadata as { reply?: string | null } | undefined;
    expect(meta?.reply?.length).toBe(SUBAGENT_LIMITS.replyMaxChars);
    expect(meta?.reply?.startsWith("SUMMARY: key findings up front.")).toBe(true);
    expect(s.runtime.backgroundTasks.replyOf(task.id)).toBe(meta?.reply ?? null);
  } finally { await s.close(); }
});
