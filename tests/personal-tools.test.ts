import { afterEach, expect, test } from "bun:test";
import type { WaitKind } from "../src/shared/thread-dot.js";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { buildPersonalThreadsTool } from "../src/server/modules/personal/personal-tools.js";
import { listWaitingOnUser } from "../src/server/modules/personal/waiting-on-user.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { ThreadLabels } from "../src/server/modules/agent/thread-labels.js";
import { ManagerThreadService } from "../src/server/modules/agent/manager-threads.js";
import { buildReadThreadTool } from "../src/server/modules/agent/tools/read-thread.js";
import type { ToolContext } from "../src/server/modules/agent/tool-registry.js";
import type { CurrentVerdict } from "../src/shared/api/thread-status.js";

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

/** The manager stop check's verdicts that show, by thread. */
const verdicts = new Map<string, CurrentVerdict>();

function setup(extra: {
  sse?: AgentSseEmitter;
  dutyIds?: Set<string>;
  threadLabels?: ThreadLabels;
  secretAsks?: (threadId: string) => readonly string[];
} = {}) {
  verdicts.clear();
  env = freshStoresEnv("md-global-tools-");
  const workStore = new WorkItemStore(env.store.db);
  const planStore = new PlanStore(env.store.db);
  const busy = new Set<string>();
  const watching = new Map<string, WaitKind>();
  const readDeps = {
    agentStore: env.agentStore, workersStore: env.workers, workStore, projectsStore: env.projects, planStore,
    isBusy: (threadId: string) => busy.has(threadId), waitKind: (threadId: string) => watching.get(threadId) ?? null,
    verdictOf: (threadId: string) => verdicts.get(threadId) ?? null,
    ...(extra.secretAsks ? { secretAsks: extra.secretAsks } : {})
  };
  const threadsTool = buildPersonalThreadsTool({
    ...readDeps,
    ...(extra.sse ? { sse: extra.sse } : {}),
    ...(extra.dutyIds ? { dutySummary: (id) => (extra.dutyIds!.has(id) ? { level: "investigate", schedules: [], schedulesOff: false, reportedSeq: 0, sidebarAddedAt: null } : null) } : {}),
    ...(extra.threadLabels ? { threadLabels: extra.threadLabels } : {})
  });
  const tools = [
    threadsTool,
    buildReadThreadTool({ agentStore: env.agentStore })
  ];
  const personal = env.agentStore.getOrCreatePersonalThread();
  const ctx = { threadId: personal.id, wakeId: "w1" } as ToolContext;
  const call = async (name: string, args: unknown) => tools.find((t) => t.name === name)!.handler(args as never, ctx) as Promise<Record<string, unknown>>;
  const describe = (name: string) => tools.find((t) => t.name === name)!.description;
  const waiting = () => listWaitingOnUser(readDeps, new ManagerThreadService({ agentStore: readDeps.agentStore }).list()) as unknown as Array<Record<string, unknown>>;
  return { env, workStore, planStore, busy, watching, call, describe, threadsTool, waiting };
}

test("threads (list) lists every open manager thread with its state and workers, never the personal agent's thread", async () => {
  const { env, call } = setup();
  const release = env.agentStore.createManagerThread("Docs overhaul");
  env.agentStore.createManagerThread("PR reviews");
  const projectId = seedProject(env.projects, { name: "m", workingDir: "/tmp/m", tmuxSessionName: "m" });
  seedWorker(env.workers, projectId, { name: "release", ownerThreadId: release.id });
  const result = await call("threads", { action: "list" });
  const threads = result.threads as Array<Record<string, unknown>>;
  expect(threads.map((t) => t.title).sort()).toStrictEqual(["Docs overhaul", "PR reviews"]);
  expect(threads.find((t) => t.title === "Docs overhaul")).toMatchObject({ id: release.id, workerCount: 1, state: "idle", stopReason: null });
  // Each thread counts only the workers it owns.
  expect(threads.find((t) => t.title === "PR reviews")).toMatchObject({ workerCount: 0 });
});

test("threads (list) and threads (read) include open questions, secret requests, and failure reasons for voice and side-chat readers", async () => {
  const secretByThread = new Map<string, string[]>();
  const { env, call } = setup({ secretAsks: (id) => secretByThread.get(id) ?? [] });
  const asked = env.agentStore.createManagerThread("Release cut");
  const secretThread = env.agentStore.createManagerThread("Deploy prod");
  const failed = env.agentStore.createManagerThread("Broken build");
  const quiet = env.agentStore.createManagerThread("Quiet thread");
  env.agentStore.appendMessage({
    threadId: asked.id,
    role: "tool",
    source: "self",
    content: {
      type: "tool_result",
      toolCallId: "c_q1",
      toolName: "questions",
      result: { asked: true, questionId: "q_cut01", question: "Ship 2.4 now?", options: [{ label: "Ship now" }, { label: "Wait" }] }
    }
  });
  secretByThread.set(secretThread.id, ['Secret "DEPLOY_TOKEN" — needed to push release image']);
  env.agentStore.finishWake(env.agentStore.createWake({ threadId: failed.id, reason: "user", triggerMessageId: null }).id, "error", "upstream 503");

  const listed = (await call("threads", { action: "list" })).threads as Array<Record<string, unknown>>;
  expect(listed.find((t) => t.id === asked.id)).toMatchObject({
    state: "needs you",
    openQuestions: [{ id: "q_cut01", question: "Ship 2.4 now?", options: ["Ship now", "Wait"] }]
  });
  expect(listed.find((t) => t.id === secretThread.id)).toMatchObject({
    state: "needs you",
    openSecretRequests: ['Secret "DEPLOY_TOKEN" — needed to push release image']
  });
  expect(listed.find((t) => t.id === failed.id)).toMatchObject({
    state: "failed",
    stopReason: null,
    errorReason: "upstream 503"
  });
  expect(listed.find((t) => t.id === quiet.id)).not.toHaveProperty("openQuestions");
  expect(listed.find((t) => t.id === quiet.id)).not.toHaveProperty("openSecretRequests");
  expect(listed.find((t) => t.id === quiet.id)).not.toHaveProperty("errorReason");

  expect(await call("threads", { action: "read", threadId: asked.id })).toEqual({
    messages: [],
    openQuestions: [{ id: "q_cut01", question: "Ship 2.4 now?", options: ["Ship now", "Wait"] }]
  });
  expect(await call("threads", { action: "read", threadId: secretThread.id })).toEqual({
    messages: [],
    openSecretRequests: ['Secret "DEPLOY_TOKEN" — needed to push release image']
  });
  expect(await call("threads", { action: "read", threadId: failed.id })).toEqual({
    messages: [],
    errorReason: "upstream 503"
  });
  expect(await call("threads", { action: "read", threadId: quiet.id })).toEqual({ messages: [] });
});

// A key written in a thread stays that thread's: another agent reading it
// gets it hidden, as a history search does.
test("read_thread hides the secrets in what it reads", async () => {
  const { env, call } = setup();
  const thread = env.agentStore.createManagerThread("Gateway keys");
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Use api_key=sk-test-abcdefghijklmnop for dev" } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "Sent with Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123", toolCalls: [] } });
  const result = await call("read_thread", { threadId: thread.id, limit: 10 });
  const texts = (result.messages as Array<{ text: string }>).map((m) => m.text);
  expect(texts.join("\n")).not.toContain("abcdefghijklmnop");
  expect(texts.every((text) => /redacted/i.test(text))).toBe(true);
});

test("threads (read) reads an archived thread too, and says when it was archived", async () => {
  const { env, call } = setup();
  const thread = env.agentStore.createManagerThread("project-1 cache expiry");
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "ship it" } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "Merged as #15.", toolCalls: [] } });
  const open = await call("threads", { action: "read", threadId: thread.id });
  expect(Object.keys(open)).toEqual(["messages"]);
  env.agentStore.archiveThread(thread.id);
  const result = await call("threads", { action: "read", threadId: thread.id });
  expect(result.archivedAt).toBe(env.agentStore.getThreadById(thread.id)!.archivedAt);
  expect((result.messages as Array<{ text: string }>).map((m) => m.text)).toEqual(["ship it", "Merged as #15."]);
});

test("threads reports missing per-action required parameters as dispatcher errors so repeat-failure stop counts them", async () => {
  const { env } = setup();
  const runtime = testAgentRuntime(env);
  try {
    const personal = env.agentStore.getOrCreatePersonalThread();
    const ctx = { threadId: personal.id, wakeId: "w1" } as ToolContext;
    const dispatch = (args: unknown) => runtime.scopes.personal.wrappedDispatcher.dispatch({ toolCallId: "c1", toolName: "threads", args }, ctx);
    expect(await dispatch({ action: "read" })).toEqual({ isError: true, error: "threadId is required for read" });
    expect(await dispatch({ action: "send", threadId: "thr_1" })).toEqual({ isError: true, error: "text is required for send" });
    expect(await dispatch({ action: "send", threadId: "thr_1", text: "   " })).toEqual({ isError: true, error: "text is required for send" });
    expect(await dispatch({ action: "rename", title: "New" })).toEqual({ isError: true, error: "threadId is required for rename" });
    expect(await dispatch({ action: "rename", threadId: "thr_1" })).toEqual({ isError: true, error: "title is required for rename" });
    expect(await dispatch({ action: "label", label: "ops" })).toEqual({ isError: true, error: "threadId is required for label" });
    expect(await dispatch({ action: "label", threadId: "thr_1" })).toEqual({ isError: true, error: "label is required for label" });
    expect(await dispatch({ action: "archive" })).toEqual({ isError: true, error: "threadId is required for archive" });
  } finally {
    runtime.dispose();
  }
});

// Thread labels: the agent reads them with the threads, and puts one on or
// takes one off with threads (label), as itself.
function labelTools() {
  const published: string[] = [];
  env = freshStoresEnv("md-global-tools-");
  const workStore = new WorkItemStore(env.store.db);
  const planStore = new PlanStore(env.store.db);
  const threadLabels = new ThreadLabels({ agentStore: env.agentStore, publish: (threadId) => { published.push(threadId); } });
  const tool = buildPersonalThreadsTool({
    agentStore: env.agentStore, workersStore: env.workers, workStore, projectsStore: env.projects, planStore,
    threadLabels
  });
  const personal = env.agentStore.getOrCreatePersonalThread();
  const call = (args: unknown) => tool.handler(args as never, { threadId: personal.id, wakeId: "w1" } as ToolContext) as Promise<Record<string, unknown>>;
  return { env, threadLabels, tool, call, published };
}

test("threads (list) rows carry each thread's labels by name, open and archived", async () => {
  const { env, call, threadLabels } = labelTools();
  const open = env.agentStore.createManagerThread("PR reviews");
  const old = env.agentStore.createManagerThread("project-2 flaky upload");
  threadLabels.add(open.id, "billing", "owner");
  threadLabels.add(open.id, "3.21", "agent");
  threadLabels.add(old.id, "voice", "agent");
  env.agentStore.archiveThread(old.id);
  const bare = env.agentStore.createManagerThread("Unlabelled");
  const rows = (await call({ action: "list" })).threads as Array<{ id: string; labels: string[] }>;
  expect(Object.fromEntries(rows.map((t) => [t.id, t.labels]))).toEqual({ [open.id]: ["billing", "3.21"], [bare.id]: [] });
  expect(((await call({ action: "list", archived: true })).threads as Array<{ labels: string[] }>).map((t) => t.labels)).toEqual([["voice"]]);
});

test("threads (label) puts a label on as the agent's, takes one off with remove: true, and answers the thread's labels", async () => {
  const { env, call, published } = labelTools();
  const thread = env.agentStore.createManagerThread("PR reviews");
  expect(await call({ action: "label", threadId: thread.id, label: "billing" })).toEqual({ labels: ["billing"] });
  expect(env.agentStore.threadLabels(thread.id)).toEqual([{ name: "billing", by: "agent" }]);
  expect(await call({ action: "label", threadId: thread.id, label: "3.21", remove: false })).toEqual({ labels: ["billing", "3.21"] });
  expect(await call({ action: "label", threadId: thread.id, label: "Billing", remove: true })).toEqual({ labels: ["3.21"] });
  expect(published).toEqual([thread.id, thread.id, thread.id]);
  // An archived thread can be labelled too.
  env.agentStore.archiveThread(thread.id);
  expect(await call({ action: "label", threadId: thread.id, label: "voice" })).toEqual({ labels: ["3.21", "voice"] });
});

test("threads (label) answers a refusal in its words", async () => {
  const { env, call } = labelTools();
  const thread = env.agentStore.createManagerThread("PR reviews");
  expect(await call({ action: "label", threadId: "thr_x", label: "billing" })).toEqual({ error: "No such thread: thr_x." });
  expect(await call({ action: "label", threadId: thread.id, label: "x".repeat(41) })).toEqual({ error: "A label is a word or two: at most 40 characters." });
  expect(await call({ action: "label", threadId: thread.id, label: "billing", remove: true })).toEqual({ error: 'That thread has no label "billing".' });
});
