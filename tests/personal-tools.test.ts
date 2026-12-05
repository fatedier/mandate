import { afterEach, expect, test } from "bun:test";
import type { WaitKind } from "../src/shared/thread-dot.js";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { buildPersonalReadTools, buildPersonalThreadsTool } from "../src/server/modules/personal/personal-tools.js";
import { threadsParams } from "../src/server/modules/personal/personal-tools-schema.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { ThreadLabels } from "../src/server/modules/agent/thread-labels.js";
import { ManagerThreadService } from "../src/server/modules/agent/manager-threads.js";
import { buildReadThreadTool } from "../src/server/modules/agent/tools/read-thread.js";
import { parseCut } from "./helpers/cut-line.js";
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
    verdictOf: (threadId: string) => verdicts.get(threadId) ?? null
  };
  const threadsTool = buildPersonalThreadsTool({
    ...readDeps,
    ...(extra.sse ? { sse: extra.sse } : {}),
    ...(extra.dutyIds ? { dutySummary: (id) => (extra.dutyIds!.has(id) ? { level: "investigate", schedules: [], schedulesOff: false, reportedSeq: 0, sidebarAddedAt: null } : null) } : {}),
    ...(extra.threadLabels ? { threadLabels: extra.threadLabels } : {})
  });
  const tools = [
    ...buildPersonalReadTools(readDeps),
    threadsTool,
    buildReadThreadTool({ agentStore: env.agentStore })
  ];
  const personal = env.agentStore.getOrCreatePersonalThread();
  const ctx = { threadId: personal.id, wakeId: "w1" } as ToolContext;
  const call = async (name: string, args: unknown) => tools.find((t) => t.name === name)!.handler(args as never, ctx) as Promise<Record<string, unknown>>;
  const describe = (name: string) => tools.find((t) => t.name === name)!.description;
  return { env, workStore, planStore, busy, watching, call, describe, threadsTool };
}

test("waiting_on_you says what its list holds: what broke first, then the questions put to the user", () => {
  expect(setup().describe("waiting_on_you")).toBe(
    "List what waits on the user, most urgent first: threads whose own turn failed or stopped, questions asked of them (by a thread's manager, or a worker's question nobody took up), and, when the manager stop check is on, threads whose latest reply waits for their decision or has a result for them to read."
  );
});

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

test("threads (list) gives each thread the state the sidebar shows: a queued message is working, a reply leaving a decision is blue, a stop says why", async () => {
  const { env, call, busy } = setup();
  // A message waits to start a turn: no wake has run yet.
  const queued = env.agentStore.createManagerThread("Docs overhaul");
  busy.add(queued.id);
  const blue = env.agentStore.createManagerThread("Release plan");
  verdicts.set(blue.id, { verdict: "decision", replySeq: 2, replyText: "Ship Friday or wait?" });
  const broken = env.agentStore.createManagerThread("Cache work");
  env.agentStore.finishWake(env.agentStore.createWake({ threadId: broken.id, reason: "user", triggerMessageId: null }).id, "error", "boom");
  const halted = env.agentStore.createManagerThread("Search timeout");
  env.agentStore.finishWake(env.agentStore.createWake({ threadId: halted.id, reason: "user", triggerMessageId: null }).id, "stuck", "schedule_wake failed 5 times in a row");
  env.agentStore.createManagerThread("PR reviews");
  const threads = (await call("threads", { action: "list" })).threads as Array<Record<string, unknown>>;
  const of = (title: string) => threads.find((t) => t.title === title);
  expect(of("Docs overhaul")).toMatchObject({ state: "working", stopReason: null });
  expect(of("Release plan")).toMatchObject({ state: "decision needed", stopReason: null });
  expect(of("Cache work")).toMatchObject({ state: "failed", stopReason: null });
  expect(of("Search timeout")).toMatchObject({ state: "stopped", stopReason: "schedule_wake failed 5 times in a row" });
  expect(of("PR reviews")).toMatchObject({ state: "idle", stopReason: null });
  // One state, not the old flags beside it.
  expect(of("Docs overhaul")).not.toHaveProperty("running");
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

test("read_thread returns the last visible rows of a manager thread and skips what only the model reads", async () => {
  const { env, call } = setup();
  const thread = env.agentStore.createManagerThread("PR reviews");
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "look at #14" } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "runtime-context", content: { type: "text", text: "## Manager runtime context" } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "fisher is on it", toolCalls: [] } });
  const result = await call("read_thread", { threadId: thread.id, limit: 10 });
  expect((result.messages as Array<{ text: string }>).map((m) => m.text)).toEqual(["look at #14", "fisher is on it"]);
  // The last N: more visible rows than asked for return only the newest.
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "and #15?" } });
  const lastTwo = await call("read_thread", { threadId: thread.id, limit: 2 });
  expect((lastTwo.messages as Array<{ text: string }>).map((m) => m.text)).toEqual(["fisher is on it", "and #15?"]);
  // The personal agent's thread is not a manager thread: refused.
  expect(await call("read_thread", { threadId: env.agentStore.getOrCreatePersonalThread().id })).toEqual({ error: expect.stringContaining("not an open manager thread") });
  expect(await call("read_thread", { threadId: "thr_missing" })).toEqual({ error: expect.stringContaining("not an open manager thread") });
});

test("read_thread cuts a long row at 4,000 characters and saves it whole for the reader", async () => {
  const { env, call } = setup();
  const thread = env.agentStore.createManagerThread("PR reviews");
  const long = `${"r".repeat(4999)}!`;
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: long, toolCalls: [] } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "s".repeat(4000) } });
  const rows = (await call("read_thread", { threadId: thread.id })).messages as Array<{ text: string; textTruncated?: boolean }>;
  expect(parseCut(rows[0]!.text)).toEqual({ kept: "r".repeat(4000), first: 4000, of: 5000, whole: long });
  expect(rows[0]!.textTruncated).toBe(true);
  expect(rows[1]).toMatchObject({ text: "s".repeat(4000) });
  expect(rows[1]!.textTruncated).toBeUndefined();
});

test("waiting_on_you lists what Home lists, labelled as Home labels it: what broke first, then questions, workers in the user's project order; a worker's failure is its manager's", async () => {
  const { env, workStore, planStore, call } = setup();
  const thread = env.agentStore.createManagerThread("Docs overhaul");
  const older = seedProject(env.projects, { name: "older", workingDir: "/tmp/o", tmuxSessionName: "o" });
  const newer = seedProject(env.projects, { name: "newer", workingDir: "/tmp/n", tmuxSessionName: "n" });
  const a = seedWorker(env.workers, older, { name: "older-asks", tmuxWindowName: "a", ownerThreadId: thread.id });
  const b = seedWorker(env.workers, newer, { name: "newer-asks", tmuxWindowName: "b", ownerThreadId: thread.id });
  planStore.update(a, { openQuestions: ["Keep the old page?"], steps: [{ title: "Rewrite", status: "in_progress" }] });
  planStore.update(b, { openQuestions: ["Drop the beta?"], steps: [{ title: "Rewrite", status: "in_progress" }] });
  // Neither asking nor broken: nothing waits on the user.
  seedWorker(env.workers, older, { name: "quiet", tmuxWindowName: "d", ownerThreadId: thread.id });
  // A worker's failure goes to its manager, not here.
  const failed = seedWorker(env.workers, older, { name: "older-failed", tmuxWindowName: "c", ownerThreadId: thread.id });
  workStore.setFailure(failed, { at: "2026-01-12T14:00:00.000Z", message: "provider returned 500", kind: "error" });
  // The user moved "newer" above "older".
  env.projects.reorderActive([newer, older]);
  const stopped = env.agentStore.createManagerThread("Docs pass");
  const wake = env.agentStore.createWake({ threadId: stopped.id, reason: "user", triggerMessageId: null });
  env.agentStore.finishWake(wake.id, "stuck", "the same call kept failing");
  const items = (await call("waiting_on_you", {})).items as Array<Record<string, unknown>>;
  expect(items.map((i) => [i.kind, i.workerName ?? i.threadTitle, i.label])).toEqual([
    ["thread", "Docs pass", "Stopped"],
    ["worker", "newer-asks", "Needs you"],
    ["worker", "older-asks", "Needs you"]
  ]);
  expect(items[0]).toMatchObject({ threadId: stopped.id, label: "Stopped", waiting: "stopped", reason: "the same call kept failing" });
});

// A question a manager put to the user waits on them at once. A worker's goes
// to its manager first, and waits on the user only when nobody took it up:
// nothing in its thread runs or will wake by itself.
test("waiting_on_you lists the questions put to the user first: a manager's at once, a worker's once its thread rests", async () => {
  const { env, planStore, busy, watching, call } = setup();
  const release = env.agentStore.createManagerThread("project-1 3.21 release");
  const docs = env.agentStore.createManagerThread("Docs overhaul");
  const projectId = seedProject(env.projects, { name: "m", workingDir: "/tmp/m", tmuxSessionName: "m" });
  const asks = seedWorker(env.workers, projectId, { name: "evict", tmuxWindowName: "a", ownerThreadId: docs.id });
  const finished = seedWorker(env.workers, projectId, { name: "fisher", tmuxWindowName: "b", ownerThreadId: docs.id });
  planStore.update(asks, { openQuestions: ["Keep the old flag as an alias?"], steps: [{ title: "Decide", status: "in_progress" }] });
  expect(planStore.update(finished, { steps: [{ title: "Ship the fix", status: "done", note: "merged as 4f2a9c1" }] })).toMatchObject({ ok: true });
  for (const question of ["Tag 3.21 today?", "Announce it?"]) {
    env.agentStore.appendMessage({
      threadId: release.id, role: "tool", source: "self",
      content: { type: "tool_result", toolCallId: `c_${question}`, toolName: "ask_user", result: { asked: true, questionId: `q_${question.length}`, question, options: [] } }
    });
  }
  const list = async () => ((await call("waiting_on_you", {})).items as Array<Record<string, unknown>>);
  const resting = await list();
  expect(resting).toEqual([
    { kind: "question", threadId: release.id, threadTitle: "project-1 3.21 release", label: "Needs you", waiting: "input", question: "Tag 3.21 today? (+1 more)" },
    { kind: "worker", workerId: asks, workerName: "evict", label: "Needs you", waiting: "input", question: "Keep the old flag as an alias?", threadId: docs.id, threadTitle: "Docs overhaul" }
  ]);
  // Its manager is in a turn (it may be answering the worker): not the user's yet.
  busy.add(docs.id);
  expect((await list()).map((i) => [i.kind, i.workerName ?? i.threadTitle])).toEqual([["question", "project-1 3.21 release"]]);
  busy.clear();
  // The worker itself asleep on a monitor will wake by itself.
  watching.set(env.agentStore.getOrCreateThread("worker", asks).id, "pane");
  expect((await list()).map((i) => i.workerName ?? i.threadTitle)).toStrictEqual(["project-1 3.21 release"]);
  // An alarm is no wait for a worker that asked: the next move is the user's.
  watching.set(env.agentStore.getOrCreateThread("worker", asks).id, "alarm");
  expect((await list()).map((i) => i.workerName ?? i.threadTitle)).toStrictEqual(["project-1 3.21 release", "evict"]);
  // Another worker of the thread still at work on an alarm holds the question back.
  watching.clear();
  expect(planStore.update(finished, { steps: [{ title: "Watch the release", status: "in_progress" }] })).toMatchObject({ ok: true });
  watching.set(env.agentStore.getOrCreateThread("worker", finished).id, "alarm");
  expect((await list()).map((i) => i.workerName ?? i.threadTitle)).toStrictEqual(["project-1 3.21 release"]);
  watching.clear();
  // The manager's own question stays while its thread works.
  busy.add(release.id);
  expect((await list())[0]).toMatchObject({ kind: "question", threadId: release.id });
  // A worker that asks reads as its question.
  busy.clear();
  expect((await list()).find((i) => i.workerName === "evict")).toMatchObject({ label: "Needs you", question: "Keep the old flag as an alias?" });
});

test("threads and manager read_thread are described word for word", () => {
  const { describe, threadsTool } = setup();
  expect(threadsTool.parameters).toBe(threadsParams);
  expect(describe("threads")).toBe([
    "List, read, message, rename, label or archive the user's threads. Pick `action`:",
    "- `list`: open threads (id, title, labels, last activity, sidebar state, worker count), or archived threads with `archived: true`.",
    "- `read`: read the last `limit` rows a person sees in `threadId` (default 10, max 50; works on archived threads too).",
    "- `send`: send `text` to an open `threadId`, or open a new thread with `newThreadTitle` (give exactly one). No confirmation: tell the user where it went. You are woken once when that thread next stops. Optional `answers` (question id `q_…` asked by that thread's manager) and `taskId` (links the thread to the task).",
    "- `rename`: rename an open `threadId` (ordinary or on duty) to `title` when the user asks; the new title stays as the user's name for that thread.",
    "- `label`: add `label` to `threadId` (open or archived), or remove it with `remove: true`. Use an existing label when one fits.",
    "- `archive`: archive an open `threadId` with its workers when the user asks. Refuses while a worker has uncommitted files or unmerged work; pass `confirmedByUser: true` only after the user says to archive anyway."
  ].join("\n"));
  const shape = threadsParams.shape;
  expect([
    shape.archived.description, shape.threadId.description, shape.limit.description,
    shape.newThreadTitle.description, shape.text.description, shape.answers.description,
    shape.taskId.description, shape.title.description, shape.label.description,
    shape.remove.description, shape.confirmedByUser.description
  ]).toEqual([
    "true lists archived threads instead of open ones (for list).",
    "A thread id from threads (list).",
    "Rows to return for read (default 10, max 50).",
    "Short title, 1-80 characters on one line, to open a new thread (for send).",
    "Message to send (for send). Put the user's own words in quotation marks; add no requirements of your own.",
    "Question id (q_…) asked by that thread's manager (for send); omit for anything else.",
    "Optional task id to link the thread to (for send).",
    "New title, 1-80 characters on one line (for rename).",
    "Label text, at most 40 characters (for label).",
    "true removes the label instead of adding it (for label).",
    "true only after the user confirmed archiving despite dirty/unmerged workers (for archive)."
  ]);
  expect(describe("read_thread")).toBe(
    "Read the last N rows a person would see in a thread (the user's messages, the manager's replies, worker reports). Default 10, max 50. An archived thread can be read too; the answer then says when it was archived."
  );
});

test("threads (list) with archived: true lists the archived threads instead, newest archived first; without it, the open ones", async () => {
  const { env, call } = setup();
  const open = env.agentStore.createManagerThread("PR reviews");
  const older = env.agentStore.createManagerThread("project-2 flaky upload");
  env.agentStore.archiveThread(older.id);
  await Bun.sleep(2);
  const newer = env.agentStore.createManagerThread("project-1 cache expiry");
  env.agentStore.archiveThread(newer.id);
  const archived = (await call("threads", { action: "list", archived: true })).threads as Array<Record<string, unknown>>;
  expect(archived.map((t) => [t.id, t.title])).toEqual([[newer.id, "project-1 cache expiry"], [older.id, "project-2 flaky upload"]]);
  expect(archived.map((t) => Object.keys(t).sort())).toEqual([["archivedAt", "id", "labels", "title"], ["archivedAt", "id", "labels", "title"]]);
  expect(archived[0]!.archivedAt).toBe(env.agentStore.getThreadById(newer.id)!.archivedAt);
  for (const args of [{ action: "list" }, { action: "list", archived: false }]) {
    expect(((await call("threads", args)).threads as Array<{ id: string }>).map((t) => t.id)).toEqual([open.id]);
  }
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

// Its list is Home's, blue rows included, each with the reply it is about.
test("waiting_on_you lists a stopped thread's decision with its reply", async () => {
  const { env, call } = setup();
  const plan = env.agentStore.createManagerThread("Release plan");
  verdicts.set(plan.id, { verdict: "decision", replySeq: 2, replyText: "Ship Friday or wait?" });
  expect((await call("waiting_on_you", {})).items).toEqual([
    { kind: "thread", threadId: plan.id, threadTitle: "Release plan", label: "Decision needed", waiting: "decision", reason: "Ship Friday or wait?" }
  ]);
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

test("threads (rename) renames open ordinary and duty threads, locks the title as the user's, broadcasts SSE, and refuses invalid targets", async () => {
  const sse = new AgentSseEmitter();
  const published: Array<{ id: string; title: string; duty: unknown }> = [];
  sse.addSink((e) => {
    if (e.event === "managerThreadUpdated") {
      const t = (e.data as { thread: { id: string; title: string; duty: unknown } }).thread;
      published.push({ id: t.id, title: t.title, duty: t.duty });
    }
  });
  const dutyIds = new Set<string>();
  const { env, call } = setup({ sse, dutyIds });
  const threadsSvc = new ManagerThreadService({ agentStore: env.agentStore });
  const personal = env.agentStore.getOrCreatePersonalThread();

  const ordinary = env.agentStore.createManagerThread("Old task");
  expect(await call("threads", { action: "rename", threadId: ordinary.id, title: "  New\n title  " })).toEqual({
    ok: true, threadId: ordinary.id, title: "New title", previous: "Old task"
  });
  // Locked as user's title: manager's own nameByAgent can no longer overwrite it.
  expect(threadsSvc.nameByAgent(ordinary.id, "Another task")).toEqual({ kind: "user", title: "New title" });

  const duty = env.agentStore.createManagerThread("Watch errors");
  dutyIds.add(duty.id);
  expect(await call("threads", { action: "rename", threadId: duty.id, title: "Proxy watch" })).toEqual({
    ok: true, threadId: duty.id, title: "Proxy watch", previous: "Watch errors"
  });
  expect(published).toEqual([
    { id: ordinary.id, title: "New title", duty: null },
    { id: duty.id, title: "Proxy watch", duty: { level: "investigate", schedules: [], schedulesOff: false, reportedSeq: 0, sidebarAddedAt: null } }
  ]);

  // Refusals: archived, missing, non-manager, blank / too long title.
  env.agentStore.archiveThread(ordinary.id);
  expect(await call("threads", { action: "rename", threadId: ordinary.id, title: "Too late" })).toEqual({ error: "thread not found" });
  expect(await call("threads", { action: "rename", threadId: "thr_missing", title: "Nope" })).toEqual({ error: "thread not found" });
  expect(await call("threads", { action: "rename", threadId: personal.id, title: "Nope" })).toEqual({ error: "thread not found" });
  expect(await call("threads", { action: "rename", threadId: duty.id, title: "   " })).toEqual({ error: "title must be 1-80 characters on one line" });
  expect(await call("threads", { action: "rename", threadId: duty.id, title: "x".repeat(81) })).toEqual({ error: "title must be 1-80 characters on one line" });
});

test("personal scope exposes unified threads (and none of the 6 old personal thread tools); manager keeps read_thread and name_thread; subagent has no threads", async () => {
  const { env } = setup();
  const runtime = testAgentRuntime(env);
  try {
    const personalNames = Object.keys(runtime.scopes.personal.wrappedDispatcher.registry.tools);
    expect(personalNames).toContain("threads");
    for (const retired of ["list_threads", "read_thread", "send_to_thread", "rename_thread", "label_thread", "archive_thread"]) {
      expect(personalNames).not.toContain(retired);
    }
    const managerNames = Object.keys(runtime.scopes.manager.wrappedDispatcher.registry.tools);
    expect(managerNames).toContain("read_thread");
    expect(managerNames).toContain("name_thread");
    expect(managerNames).not.toContain("threads");
    const subagentNames = Object.keys(runtime.scopes.subagent.wrappedDispatcher.registry.tools);
    expect(subagentNames).not.toContain("threads");
    // Personal prompt carries the rule verbatim.
    const personalThread = env.agentStore.getOrCreatePersonalThread();
    const prompt = await runtime.scopes.personal.buildSystemPrompt(personalThread.id);
    expect(prompt).toContain("- Rename a thread only when the user asks you to; never on your own.");
  } finally {
    runtime.dispose();
  }
});
